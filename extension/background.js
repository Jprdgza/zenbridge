"use strict";
// zenbridge background page. Arming state lives ONLY in this in-memory Map
// (never persisted, so it resets when the browser restarts).
// Every host request goes through handleRequest(): the single choke point.

const armed = new Map();  // tabId -> Set of scope entries (origins, or "scheme://host:*")
// ZB-11: when you handed each of those over. After ZB_SESSION_MAX_HOURS it is taken back, session or not. A tab Claude opens
// counts from the session's start, or from the newest tab you handed over: opening tabs never buys more time.
const armedAt = new Map();  // tabId -> ms
function arm(tabId, scope, at) {
  armed.set(tabId, scope);
  armedAt.set(tabId, at);
  scheduleExpiry();
}
const NO_ID = "0".repeat(16);
const PAGE_CODES = ["OUT_OF_SCOPE", "INVALID", "REFUSED", "INTERNAL"];

class ZbError extends Error {
  constructor(code, message, tabUrl) { super(message); this.code = code; this.tabUrl = tabUrl; }
}

// ------------------------------------------------------------ badge + arming
const TITLES = {
  "": "zenbridge: click to arm this tab for Claude",
  ON: "zenbridge: ARMED - click to disarm",
  "!!": "zenbridge: armed but OUT OF SCOPE (Claude is blocked) - click to disarm, Shift+click to add this site",
  WORK: "zenbridge: Claude is WORKING in this tab right now - click to take it back",
  "II": "zenbridge: Claude is PAUSED after too many actions in a short time - click to let it continue",
};
const ignore = () => {};
let session = false;  // a session lets Claude open its own tabs without any armed page
let hostStatus = "connecting";  // "connected" | "missing" (companion app not installed) | "disconnected"
// ZB-8: the kinds of site Claude has seen since Claude was last fully off ("local" = allowlist or loopback,
// "public" = the rest), whether you armed a local tab by hand, and the origins you allowed it to cross into.
const crossing = { touched: new Set(), handArmedLocal: false, approved: new Set() };
// Moving data between sites is your call (finding 1, ZB-01..04). approved = origins you handed Claude or allowed it to
// use, read = origins whose content reached Claude, sends = "from to" pairs you allowed it to carry data across.
// Cleared when Claude is turned off.
// framed = sites you allowed to show in screenshots as frames of another page (not to be used themselves).
const sites = { approved: new Set(), framed: new Set(), read: new Set(), sends: new Set() };
// A full set never forgets: once read or sends can't grow, zenbridge can't tell what is new, so every send asks.
const SITES_MAX = 2000;
let sitesFull = false;
function remember(set, x) {
  if (set.has(x)) return;
  if (set.size >= SITES_MAX) { sitesFull = true; return; }
  set.add(x);
}
// ZB-01: the exact addresses of links a site showed on its own pages (page origin = link origin). Following one back
// to that site carries nothing new, so it needs no question. Kept raw here (Claude only gets redacted ones), newest
// 1000 per site and 200 sites.
const linksFrom = new Map();  // origin -> Set of URLs
function rememberLink(origin, href) {
  if (zbOriginOf(href) !== origin) return;
  let set = linksFrom.get(origin);
  if (!set) {
    if (linksFrom.size >= 200) linksFrom.delete(linksFrom.keys().next().value);
    linksFrom.set(origin, set = new Set());
  }
  if (set.size >= 1000) set.delete(set.values().next().value);
  set.add(new URL(href).href);
}
// ZB-02: a page load zenbridge stopped in one of Claude's tabs, told to Claude on its next call there.
const blocked = new Map();  // tabId -> the site it was going to
// ZB-08: tabs Claude is opening, from before their first request until they are armed (or not), with the scope they will
// get. The network checks below treat them like armed tabs; nothing else does.
const pending = new Map();  // tabId -> scope
const guardedScope = (tabId) => armed.get(tabId) || pending.get(tabId);
// ZB-14 / R-041: a runaway or injected loop can't fire thousands of actions. More than actionCap tool calls in
// actionCapWindowSeconds pauses Claude (every call answers PAUSED, and the companion app logs it) until you
// click the zenbridge button. Turning Claude off clears it.
let paused = false;
let callTimes = [];
function setPaused(on) {
  paused = on;
  callTimes = [];
  setGlobalBadge();
  for (const tabId of armed.keys()) browser.tabs.get(tabId).then((t) => setBadge(tabId, t.url), ignore);
}

// ZB-12: origins whose name looks public but that resolve to, or were reached at, a local address.
const localByAddress = new Set();
const isLocal = (origin) => zbIsLocal(origin, ZB_CONFIG.allowlist) || localByAddress.has(origin);
const zoneOf = (origin) => (isLocal(origin) ? "local" : "public");
// Ask DNS where a public-looking name points (localtest.me, *.nip.io and split-horizon names point at local
// addresses). Any local answer makes the origin local. Answers are cached for a minute; a failed lookup
// leaves the name as it looks (the page won't load anyway), and the connected-address check below still runs.
const dnsSeen = new Map();
async function resolveZone(origin) {
  if (isLocal(origin) || !browser.dns) return zoneOf(origin);
  let host;
  try { host = new URL(origin).hostname; } catch (e) { return zoneOf(origin); }
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return zoneOf(origin);  // a literal: zbIsLocal already decided
  const hit = dnsSeen.get(host);
  if (!hit || Date.now() - hit.t > 60000) {
    let addresses = [];
    try {
      const r = await withTimeout(browser.dns.resolve(host), 3000, "DNS lookup timed out");
      addresses = Array.isArray(r && r.addresses) ? r.addresses : [];
    } catch (e) { addresses = []; }
    if (dnsSeen.size > 500) dnsSeen.clear();
    dnsSeen.set(host, { t: Date.now(), local: addresses.some(zbIsLocalAddress) });
  }
  if (dnsSeen.get(host).local) markLocal(origin);
  return zoneOf(origin);
}
// The zone without waiting for DNS: by name or literal, or the last DNS answer if there is one (finding 6).
function zoneByCache(origin) {
  if (isLocal(origin)) return "local";
  let host;
  try { host = new URL(origin).hostname; } catch (e) { return "public"; }
  const hit = dnsSeen.get(host);
  return hit && hit.local ? "local" : "public";
}
// Has this site's address been checked? Yes for literals, names that are local anyway, and DNS answers under a minute old.
function addressKnown(origin) {
  if (isLocal(origin) || !browser.dns) return true;
  const host = new URL(origin).hostname;
  const hit = dnsSeen.get(host);
  return host.startsWith("[") || /^[\d.]+$/.test(host) || (!!hit && Date.now() - hit.t <= 60000);
}
function markLocal(origin) {
  if (!origin || localByAddress.has(origin)) return;
  if (localByAddress.size > 1000) localByAddress.clear();
  localByAddress.add(origin);
}

// Settings from the settings page; sanitized, since storage is just data.
function applySettings(raw) { Object.assign(ZB_CONFIG, zbSanitizeSettings(raw, ZB_DEFAULTS, ZB_TUNABLE)); }
const settingsReady = browser.storage.local.get("settings").then((r) => applySettings(r.settings), () => applySettings(undefined));
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) applySettings(changes.settings.newValue);
});

// ZB-9: 1.5.0 and 1.5.1 saved every setting whenever you changed one, so a saved alwaysOn: true outlived its
// default turning off. Updating from those turns it off once, keeps only settings that differ from the
// defaults, ends any session that resumed because of it, and opens a page saying why.
let noResume = false;
browser.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  if (reason !== "update" || !zbVersionLess(previousVersion, "1.5.2")) return;
  noResume = true;
  if (session) endAll();
  try {
    const stored = (await browser.storage.local.get("settings")).settings;
    const wasOn = !!(stored && typeof stored === "object" && stored.alwaysOn === true);
    const s = zbSettingsDiff({ ...zbSanitizeSettings(stored, ZB_DEFAULTS, ZB_TUNABLE), alwaysOn: false }, ZB_DEFAULTS, ZB_TUNABLE);
    await browser.storage.local.set({ settings: s });
    applySettings(s);
    if (wasOn) await browser.tabs.create({ url: browser.runtime.getURL("pages/notice.html") });
  } catch (e) { applySettings({ ...ZB_CONFIG, alwaysOn: false }); }
});

// Read by the start and settings pages through runtime.getBackgroundPage().
function zbStatus() {
  return { host: hostStatus, session, armedTabs: armed.size, setupUrl: ZB_SETUP_URL };
}

// The toolbar badge without a tab-specific one: "!" if the companion app is missing, "AI" when Claude is on.
function setGlobalBadge() {
  if (paused) {
    browser.browserAction.setBadgeText({ text: "II" }).catch(ignore);
    browser.browserAction.setBadgeBackgroundColor({ color: ZB_COLORS.warn }).catch(ignore);
    browser.browserAction.setTitle({ title: TITLES.II }).catch(ignore);
    return;
  }
  const missing = hostStatus === "missing";
  browser.browserAction.setBadgeText({ text: missing ? "!" : session ? "AI" : "" }).catch(ignore);
  browser.browserAction.setBadgeBackgroundColor({ color: missing ? ZB_COLORS.warn : ZB_COLORS.accent }).catch(ignore);
  if (browser.browserAction.setBadgeTextColor) browser.browserAction.setBadgeTextColor({ color: ZB_COLORS.crust }).catch(ignore);
  browser.browserAction.setTitle({ title: missing ? "zenbridge: the companion app is not installed - open the add-on's settings for setup"
    : session ? "zenbridge: Claude is ON - click a page to hand it to Claude (Alt+Shift+K turns Claude off)"
      : "zenbridge: click to arm this tab, or click on a new tab / Alt+Shift+C to turn Claude on" }).catch(ignore);
}

// ZB-06: tabs Claude is using right now, or was in the last 5 seconds. A page can draw over anything inside the page, but
// not over the toolbar, so the badge says it too, whatever the activity setting.
const working = new Map();  // tabId -> timer that ends it (0 while a call runs)
function startWork(tabId, url) {
  clearTimeout(working.get(tabId));
  working.set(tabId, 0);
  setBadge(tabId, url);
}
function endWork(tabId) {
  if (!working.has(tabId)) return;
  clearTimeout(working.get(tabId));
  working.set(tabId, setTimeout(() => {
    working.delete(tabId);
    browser.tabs.get(tabId).then((t) => setBadge(tabId, t.url), ignore);
  }, 5000));
}

function setBadge(tabId, url) {
  const b = paused && armed.has(tabId) ? { text: "II", color: ZB_COLORS.warn } : zbBadge(armed.get(tabId), url);
  if (b.text === "ON" && working.has(tabId)) b.text = "WORK";
  // null falls back to the global badge (session indicator) for unarmed tabs
  browser.browserAction.setBadgeText({ tabId, text: b.text || null }).catch(ignore);
  browser.browserAction.setTitle({ tabId, title: b.text ? TITLES[b.text] : null }).catch(ignore);
  if (b.color) browser.browserAction.setBadgeBackgroundColor({ tabId, color: b.color }).catch(ignore);
  if (b.color && browser.browserAction.setBadgeTextColor) browser.browserAction.setBadgeTextColor({ tabId, color: ZB_COLORS.crust }).catch(ignore);
}

// With nothing armed and no session, drop every optional host grant (incl. <all_urls>).
function releaseIfIdle() {
  if (armed.size > 0 || session) return;
  crossing.touched.clear();
  crossing.approved.clear();
  crossing.handArmedLocal = false;
  for (const set of Object.values(sites)) set.clear();
  sitesFull = false;
  linksFrom.clear();
  blocked.clear();
  browser.permissions.getAll().then((p) => {
    if (armed.size === 0 && !session && p.origins.length) return browser.permissions.remove({ origins: p.origins });
  }).catch(ignore);
}

// Claude's access ends on its own sessionMaxHours after you turned it on (ZB-3). The start time is kept in
// storage, so restarting the browser never extends a session.
const SESSION_KEY = "sessionStartedAt";
let sessionStartedAt = 0;
let expiryTimer = null;
const sessionLeftMs = () => sessionStartedAt + ZB_SESSION_MAX_HOURS * 3600000 - Date.now();
function sessionExpired() { return session && sessionLeftMs() <= 0; }
const tabLeftMs = (tabId) => (armedAt.get(tabId) || 0) + ZB_SESSION_MAX_HOURS * 3600000 - Date.now();
// Runs on a timer and before every tool call.
function expireOld() {
  if (sessionExpired()) endAll();
  for (const tabId of [...armed.keys()]) if (tabLeftMs(tabId) <= 0) disarm(tabId);
}
function scheduleExpiry() {
  clearTimeout(expiryTimer);
  if (!session && !armed.size) return;
  // Re-check at least hourly: timers run late after the computer sleeps.
  const left = [...(session ? [sessionLeftMs()] : []), ...[...armed.keys()].map(tabLeftMs)];
  expiryTimer = setTimeout(() => { expireOld(); scheduleExpiry(); }, Math.max(1000, Math.min(...left, 3600000)));
}

function setSession(on, startedAt) {
  session = on;
  if (on) {
    sessionStartedAt = startedAt || Date.now();
    if (!startedAt) browser.storage.local.set({ [SESSION_KEY]: sessionStartedAt }).catch(ignore);
  } else {
    sessionStartedAt = 0;
    browser.storage.local.remove(SESSION_KEY).catch(ignore);
  }
  scheduleExpiry();
  setGlobalBadge();
  releaseIfIdle();
}

// Zen can't show a permission prompt on its new-tab page, so starting a session goes through
// an extension page with its own "Turn Claude on" button (pages/start.html).
const START_URL = browser.runtime.getURL("pages/start.html");
let startPending = false;  // a grant only starts a session if you asked for one (or in always-on mode)
function startSession(tabId) {
  startPending = true;
  (tabId === undefined ? browser.tabs.create({ url: START_URL }) : browser.tabs.update(tabId, { url: START_URL })).catch(ignore);
}
// The grant may come from the start page, the add-ons manager, or arming a tab.
browser.permissions.onAdded.addListener((p) => {
  if (!session && (ZB_CONFIG.alwaysOn || startPending) && p.origins && p.origins.includes("<all_urls>")) {
    startPending = false;
    setSession(true);
  }
});
browser.permissions.onRemoved.addListener((p) => {
  if (session && p.origins && p.origins.includes("<all_urls>")) endAll();
});

function endAll() {
  if (paused) setPaused(false);
  for (const id of [...confirms.keys()]) finishConfirm(id, false);
  pending.clear();
  for (const tabId of [...armed.keys()]) disarm(tabId);
  setSession(false);
}

// Purple (Catppuccin-ish) "Claude" tab group for controlled tabs; silently skipped where tab groups are unsupported.
const claudeGroups = new Map();  // windowId -> groupId
async function setGrouped(tabId, on) {
  if (!ZB_CONFIG.tabGroup || typeof browser.tabs.group !== "function") return;
  try {
    const tab = await browser.tabs.get(tabId);
    if (!on) {
      if ([...claudeGroups.values()].includes(tab.groupId)) await browser.tabs.ungroup(tabId);
      return;
    }
    if (tab.pinned) return;
    const existing = claudeGroups.get(tab.windowId);
    let gid;
    try { gid = await browser.tabs.group(existing === undefined ? { tabIds: tabId } : { tabIds: tabId, groupId: existing }); }
    catch (e) { gid = await browser.tabs.group({ tabIds: tabId }); }  // old group was closed
    claudeGroups.set(tab.windowId, gid);
    if (browser.tabGroups) await browser.tabGroups.update(gid, { title: "Claude", color: "purple" });
  } catch (e) { /* unsupported or tab gone: the badge still shows control */ }
}

const injectedCss = new Map();  // tabId -> CSS strings inject_css added (gone after navigation)
const consoleTabs = new Set();  // tabs where Claude asked for console messages: re-hooked on each page load
const net = new Map();          // tabId -> { doc: page origin, list: requests } (armed tabs only, in memory)
const uploads = new Map();      // uploadId -> pieces of a file on its way to file_upload
function clearCss(tabId) {
  const list = injectedCss.get(tabId) || [];
  injectedCss.delete(tabId);
  return Promise.all(list.map((css) => browser.scripting.removeCSS({ target: { tabId, frameIds: [0] }, css }).catch(ignore)));
}

function forgetTab(tabId) {
  clearTimeout(working.get(tabId));
  working.delete(tabId);
  pending.delete(tabId);
  injectedCss.delete(tabId);
  consoleTabs.delete(tabId);
  net.delete(tabId);
  blocked.delete(tabId);
}

function disarm(tabId) {
  armed.delete(tabId);
  armedAt.delete(tabId);
  clearTimeout(working.get(tabId));
  working.delete(tabId);
  consoleTabs.delete(tabId);
  net.delete(tabId);
  blocked.delete(tabId);
  clearCss(tabId);
  setBadge(tabId, undefined);
  setGrouped(tabId, false);
  releaseIfIdle();
}

browser.browserAction.onClicked.addListener((tab, info) => {
  if (paused) { setPaused(false); return; }  // the click only lets Claude continue
  const origin = zbArmable(tab.url) ? zbOriginOf(tab.url) : null;
  const shift = !!(info && Array.isArray(info.modifiers) && info.modifiers.includes("Shift"));
  const decision = zbArmDecision(armed.get(tab.id), origin, shift);
  if (decision === "disarm") { disarm(tab.id); return; }
  if (decision === "refuse") {  // new tab, homepage, about: pages: start a tab-less session (always-on: never toggles off)
    if (!session) startSession(tab.id); else if (!ZB_CONFIG.alwaysOn) endAll();
    return;
  }
  const extra = decision === "arm" && zbInScope(ZB_CONFIG.allowlist, origin) ? ZB_CONFIG.allowlist.map(zbHostPattern) : [];
  // permissions.request must be the first call in the click handler (user gesture).
  // <all_urls> is needed by tabs.captureTab.
  browser.permissions.request({ origins: [...new Set([zbHostPattern(origin), ...extra, "<all_urls>"])] }).then((granted) => {
    if (!granted) return;
    if (isLocal(origin)) crossing.handArmedLocal = true;
    sites.approved.add(origin);  // you handed it this site
    if (decision === "arm") { arm(tab.id, zbNewScope(origin, ZB_CONFIG), Date.now()); setGrouped(tab.id, true); }
    else if (armed.has(tab.id)) armed.get(tab.id).add(origin);
    setBadge(tab.id, tab.url);
  });
});

browser.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "loading") injectedCss.delete(tabId);  // navigation/reload drops inserted CSS
  if (info.status === "complete" && consoleTabs.has(tabId)) hookConsole(tabId);
  if (armed.has(tabId)) setBadge(tabId, tab.url);
});
browser.tabs.onRemoved.addListener((tabId) => { armed.delete(tabId); armedAt.delete(tabId); forgetTab(tabId); releaseIfIdle(); });

// Network log for network_requests: armed tabs only, newest 500 per tab, credentials in URLs redacted.
// Each entry remembers the page that made it, so nothing from an out-of-scope page is ever shown.
function onNetwork(d, error) {
  if (!guardedScope(d.tabId)) return;
  const url = zbRedactUrl(d.url);
  if (!url) return;
  const doc = d.type === "main_frame" ? zbOriginOf(d.url) : zbOriginOf(d.documentUrl || d.originUrl || "");
  let rec = net.get(d.tabId);
  if (!rec) net.set(d.tabId, rec = { doc, list: [] });
  rec.list.push({ method: String(d.method || "").slice(0, 16), url, type: String(d.type || "").slice(0, 40),
    status: Math.min(999, Math.max(0, Math.round(Number(d.statusCode) || 0))), time: Number(d.timeStamp) || 0, doc,
    ...(error ? { error: String(error).slice(0, 200) } : {}) });
  if (rec.list.length > 500) rec.list.splice(0, rec.list.length - 500);
}
// The sites a tab is limited to; go-anywhere ("*") doesn't count, since there every new site is your call.
const inOwnScope = (scope, origin) => zbInScope([...(scope || [])].filter((e) => e !== "*"), origin);
if (browser.webRequest) {
  const all = { urls: ["<all_urls>"] };
  browser.webRequest.onBeforeRequest.addListener((d) => {
    if (d.type !== "main_frame" || !guardedScope(d.tabId)) return {};
    const doc = zbOriginOf(d.url);
    // A page load in one of Claude's tabs (a link it clicked, a redirect, history, a reload) is cancelled before the
    // request is sent if you haven't allowed the site: it isn't one you handed over or allowed, nor one this tab is
    // limited to (ZB-02), or it would cross the public/local line (finding 6; the zone comes from the name, an IP
    // literal, or a cached DNS answer). tab_open and navigate ask first, so their loads are already allowed.
    // To browse somewhere else in the tab yourself, take it back first.
    if (doc && (!(sites.approved.has(doc) || inOwnScope(guardedScope(d.tabId), doc))
      || zbCrossingNeedsOk(doc, zoneByCache(doc) === "local", crossing))) {
      blocked.set(d.tabId, doc);
      return { cancel: true };
    }
    const rec = net.get(d.tabId);  // a new site in the tab starts a fresh log
    if (!rec || rec.doc !== doc) net.set(d.tabId, { doc, list: [] });
    return {};
  }, { ...all, types: ["main_frame"] }, ["blocking"]);
  browser.webRequest.onCompleted.addListener((d) => onNetwork(d), all);
  browser.webRequest.onErrorOccurred.addListener((d) => onNetwork(d, d.error), all);
  // ZB-12: the address each request in an armed tab actually connected to. A local one for a site that looks
  // public (DNS rebinding, or a name that points home) is a crossing you haven't allowed: the response is
  // cancelled before the page sees it, the origin is treated as local from now on, and the next tool call on
  // it asks you first. onResponseStarted (not blocking) marks it too, in case cancelling isn't possible.
  // Returns the origin when a site named like a public one answered from a local address (names that are
  // local anyway, like localhost or your allowlist, are expected to).
  const connectedLocal = (d) => {
    if (!guardedScope(d.tabId) || !d.ip || !zbIsLocalAddress(d.ip)) return null;
    const origin = zbOriginOf(d.url);
    return origin && !zbIsLocal(origin, ZB_CONFIG.allowlist) ? origin : null;
  };
  if (browser.webRequest.onHeadersReceived) {
    browser.webRequest.onHeadersReceived.addListener((d) => {
      const origin = connectedLocal(d);
      if (!origin) return {};
      markLocal(origin);
      // Cancelled unless reaching it as a local site is already fine (you allowed it, or no crossing yet).
      if (!zbCrossingNeedsOk(origin, true, crossing)) return {};
      if (d.type === "main_frame" && pending.has(d.tabId)) blocked.set(d.tabId, origin);  // tab_open is waiting for it
      return { cancel: true };
    }, all, ["blocking"]);
  }
  if (browser.webRequest.onResponseStarted) {
    browser.webRequest.onResponseStarted.addListener((d) => { const origin = connectedLocal(d); if (origin) markLocal(origin); }, all);
  }
}
browser.commands.onCommand.addListener((name) => {
  if (name === "disarm-all") endAll();
  if (name === "start-session" && !session) startSession();
});
// Armed tabs never survive a restart. In always-on mode the session does, if you granted it before
// (Firefox keeps the grant) and it hasn't reached its time limit; Alt+Shift+K revokes the grant, so
// Claude stays off until you click again. A grant with no recorded start time counts as expired.
settingsReady.then(async () => {
  let granted = false, started = 0;
  if (ZB_CONFIG.alwaysOn) {
    try {
      granted = await browser.permissions.contains({ origins: ["<all_urls>"] });
      started = Number((await browser.storage.local.get(SESSION_KEY))[SESSION_KEY]) || 0;
    } catch (e) { granted = false; }
  }
  const age = Date.now() - started;
  if (!noResume && ZB_CONFIG.alwaysOn && granted && started > 0 && age >= 0 && age < ZB_SESSION_MAX_HOURS * 3600000) setSession(true, started);
  else setSession(false);
});

// ------------------------------------------------------ asking you (ZB-7, ZB-8)
// Uploads, and moves between public sites and local addresses, wait for your click in a zenbridge window
// (pages/confirm.html). A web page can't script, frame or cover an extension window, and nothing the MCP
// server or the host sends can answer it: only that page's trusted click calls zbConfirmAnswer. Closing the
// window, Alt+Shift+K or no answer within confirmTimeoutSeconds (60 s) counts as no.
// ZB-12: a call asks in one window, naming everything it needs your OK for, and has one deadline, counted from when it
// arrived and shorter than the host's own timeout: after it the window closes and nothing is done, whatever you click.
// The one case with a second window: a site you just allowed turns out to live at a local address (ZB-03: that can't be
// looked up before you allow it). It has only the time that is left.
const CONFIRM_URL = browser.runtime.getURL("pages/confirm.html");
const confirms = new Map();  // id -> { details, resolve, windowId, timer }
function finishConfirm(id, allow) {
  const c = confirms.get(id);
  if (!c) return;
  confirms.delete(id);
  clearTimeout(c.timer);
  if (c.windowId !== undefined) browser.windows.remove(c.windowId).catch(ignore);
  c.resolve(allow === true);
}
// Used only by pages/confirm.js, through runtime.getBackgroundPage().
function zbConfirmDetails(id) { const c = confirms.get(id); return c ? JSON.stringify(c.details) : null; }
function zbConfirmAnswer(id, allow) { finishConfirm(id, allow === true); }
browser.windows.onRemoved.addListener((windowId) => {
  for (const [id, c] of confirms) if (c.windowId === windowId) finishConfirm(id, false);
});
const newCall = () => ({ deadline: Date.now() + ZB_SCHEMA.limits.confirmTimeoutSeconds * 1000, asked: false });
const tooLate = (call) => Date.now() > call.deadline;
async function askUser(details, call) {
  call.asked = true;
  if (tooLate(call)) return false;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const answer = new Promise((resolve) => {
    confirms.set(id, { details, resolve, windowId: undefined,
      timer: setTimeout(() => finishConfirm(id, false), Math.max(0, call.deadline - Date.now())) });
  });
  try {
    const w = await browser.windows.create({ type: "popup", url: `${CONFIRM_URL}#${id}`, width: 480, height: 380 });
    const c = confirms.get(id);
    if (c) c.windowId = w.id; else browser.windows.remove(w.id).catch(ignore);
  } catch (e) { finishConfirm(id, false); }
  return await answer && !tooLate(call);
}

// ---- What a call needs your OK for. One question covers all of it.
// cross: it moves between public sites and local addresses (ZB-8). newSite: you haven't handed Claude this site or
// allowed it. from: sites Claude read whose content could ride along, for calls that can put something into a page
// or an address (full: it read more sites than zenbridge can track). longQuery: see checkDestination.
function needsOf(origin, local, send) {
  return { origin, local, cross: zbCrossingNeedsOk(origin, local, crossing), newSite: !sites.approved.has(origin),
    from: send ? zbSendSources(sites.read, origin, sites.sends) : [], full: !!send && sitesFull };
}
const mustAsk = (n) => !!(n.cross || n.newSite || n.from.length || n.full || n.longQuery || (n.frames && n.frames.length));
const sourcesOf = (n) => ({ from: n.from.slice(0, 20), more: Math.max(0, n.from.length - 20), ...(n.full ? { full: true } : {}) });
const seenZones = () => ({ seenPublic: crossing.touched.has("public"), seenLocal: crossing.touched.has("local") });
function refusal(n, what, tabUrl) {
  const why = [n.newSite && "it is a site Claude hasn't used since it was turned on",
    n.cross && "it moves between public sites and local addresses",
    n.longQuery && `its query is longer than ${ZB_LONG_QUERY} characters`,
    n.frames && n.frames.length && "the page shows frames from other sites",
    (n.from.length || n.full) && "it could carry what Claude read on another site"].filter(Boolean);
  return new ZbError("REFUSED", `the user did not allow Claude to ${what} ${n.origin} (asked because ${why.join("; ")}; `
    + "no answer within 60 s counts as no)", tabUrl);
}
function allowed(n) {  // you clicked Allow
  if (n.cross) crossing.approved.add(zbCrossingKey(n.origin, n.local));
  sites.approved.add(n.origin);
  for (const f of n.from) remember(sites.sends, zbSendKey(f, n.origin));
  for (const f of n.frames || []) {
    sites.framed.add(f.origin);
    // You allowed seeing the page and its frames together, whichever side of the public/local line each is on.
    crossing.approved.add(zbCrossingKey(f.origin, f.local));
    if (f.cross) crossing.approved.add(zbCrossingKey(n.origin, n.local));
  }
}

// ZB-05: every frame in a tab, from the browser itself: a page can't hide one from this list (in a shadow root, say, or
// deeply nested). Returns the frame sites other than the page's own; about:blank and srcdoc frames belong to the frame
// they are in. unknown = something that is neither a site nor the page's own data: page (another add-on's frame).
async function foreignFrames(tabId, pageOrigin) {
  let list = null;
  try { list = await browser.webNavigation.getAllFrames({ tabId }); } catch (e) { list = null; }
  if (!Array.isArray(list) || !list.length) return null;
  const byId = new Map(list.map((f) => [f.frameId, f]));
  const originOf = (f, depth) => {
    if (!f || depth > 200) return "?";
    const url = String(f.url || "");
    if (/^about:(blank|srcdoc)([?#]|$)/.test(url)) return f.frameId === 0 ? "?" : originOf(byId.get(f.parentFrameId), depth + 1);
    if (url.startsWith("data:")) return "data:";
    return zbOriginOf(url.startsWith("blob:") ? url.slice(5) : url) || "?";
  };
  const all = new Set(list.map((f) => originOf(f, 0)));
  all.delete(pageOrigin);
  return { sites: [...all].filter((o) => o !== "?" && o !== "data:"), data: all.has("data:"), unknown: all.has("?") };
}
// Before a screenshot. A tab limited to its own sites shows no foreign frame at all; in go-anywhere mode each frame's site
// is checked like a page (you allowed it, and it is on the same side of the public/local line). Returns the ones to ask about.
const FRAMES_REFUSED = "page shows cross-origin frames/embeds that a screenshot would reveal; use click/scroll instead";
async function checkFrames(ctx, pageLocal) {
  const f = await foreignFrames(ctx.tab.id, ctx.origin);
  if (!f) throw new ZbError("REFUSED", "the browser didn't list this page's frames, so a screenshot can't be checked", ctx.url);
  if (f.unknown || (!ctx.scope.has("*") && (f.sites.length || f.data))) throw new ZbError("REFUSED", FRAMES_REFUSED, ctx.url);
  const state = { ...crossing, touched: new Set([...crossing.touched, pageLocal ? "local" : "public"]) };
  ctx.frames = await Promise.all(f.sites.map(async (origin) => {  // the page already loaded these, so looking them up tells nobody anything
    const local = (await resolveZone(origin)) === "local";
    return { origin, local, cross: zbCrossingNeedsOk(origin, local, state) };
  }));
  return ctx.frames.filter((x) => x.cross || !(sites.approved.has(x.origin) || sites.framed.has(x.origin)));
}
const framesOf = (n) => (n.frames && n.frames.length ? { frames: n.frames.slice(0, 20).map((f) => f.origin), moreFrames: Math.max(0, n.frames.length - 20),
  localFrames: n.frames.some((f) => f.local) } : {});

// ZB-03: a DNS lookup sends the name itself out, and Claude picks the name, so nothing is looked up before you said yes
// (or before it is clear that nothing needs asking). If the name then turns out to point at a local address you haven't
// allowed, that is a second question. Returns the zone.
async function checkAddress(n, what, tabUrl, call) {
  if ((await resolveZone(n.origin)) !== "local") return "public";
  if (!n.local && zbCrossingNeedsOk(n.origin, true, crossing)) {
    const m = { ...needsOf(n.origin, true, false), cross: true };
    if (!await askUser({ kind: "cross", origin: n.origin, local: true, ...seenZones() }, call)) throw refusal(m, what, tabUrl);
    allowed(m);
  }
  return "local";
}

const lateError = (tabUrl) => new ZbError("TIMEOUT", "this took longer than the time a call has, so nothing was done", tabUrl);

// ZB-07: exactly what a call would put into the page, for the question about it.
function payloadOf(tool, a) {
  if (tool === "type") return `${a.text}${a.key ? `\n(then presses ${a.key})` : ""}`;
  if (tool === "key") return `${a.keys}${a.repeat > 1 ? ` (${a.repeat} times)` : ""}`;
  if (tool === "form_input") return a.value !== undefined ? a.value : a.checked ? "(checks the box)" : "(unchecks the box)";
  if (tool === "inject_css") return a.clear ? "(removes the CSS it added)" : a.css;
  return undefined;
}

// Before a tool touches the page in `ctx`: ask if anything above applies. Returns the tab as it is after the answer.
async function checkPage(ctx, tool, call, args = {}) {
  const send = !DELIVERS_NOTHING.includes(tool);
  const n = needsOf(ctx.origin, zoneByCache(ctx.origin) === "local", send);
  const what = tool === "click" ? "click on" : send ? "act on" : "use";
  const from = ctx.origin;
  if (tool === "screenshot" && !ctx.tab.discarded) n.frames = await checkFrames(ctx, n.local);
  const frames = ctx.frames;
  const text = payloadOf(tool, args);
  if (mustAsk(n)) {
    if (call.asked) {
      throw new ZbError("REFUSED", "the page this landed on needs the user's OK too, and one call asks only once; it went back, so call this again", ctx.url);
    }
    const sources = { ...(n.from.length || n.full ? { tool, ...sourcesOf(n), ...(text === undefined ? {} : { text }) } : {}), ...framesOf(n) };
    const ok = await askUser(n.cross
      ? { kind: "cross", origin: n.origin, local: n.local, ...seenZones(), ...(n.newSite ? { newSite: true } : {}), ...sources }
      : n.newSite ? { kind: "site", url: ctx.url, origin: n.origin, local: n.local, newSite: true, crossing: false, longQuery: false,
        ...seenZones(), from: [], more: 0, ...sources, here: true }
        : { kind: n.from.length || n.full ? "send" : "frames", origin: n.origin, ...sources }, call);
    if (!ok) throw refusal(n, what, ctx.url);
    allowed(n);
  }
  const zone = await checkAddress(n, what, ctx.url, call);
  if (mustAsk(n) || (zone === "local") !== n.local) {
    ctx = await resolveArmedTab(ctx.tab.id);  // the tab may have moved on while you decided
    if (ctx.origin !== from) throw new ZbError("REFUSED", "the page changed while waiting for the user; nothing was done", ctx.url);
  }
  crossing.touched.add(zone);
  if (frames) {
    ctx.frames = frames;
    for (const f of frames) { crossing.touched.add(f.local ? "local" : "public"); remember(sites.read, f.origin); }
  }
  return ctx;
}

// Before tab_open or navigate takes Claude to `url`. Anything in an address can carry data, its path too (ZB-01), so
// sites Claude read count unless this exact address is a link the target site itself showed. In go-anywhere mode a
// query and fragment over ZB_LONG_QUERY characters always asks. The window shows the whole URL. Returns the zone.
async function checkDestination(url, tabUrl, call) {
  const origin = zbOriginOf(url);
  const ownLink = !!linksFrom.get(origin) && linksFrom.get(origin).has(new URL(url).href);
  const n = needsOf(origin, zoneByCache(origin) === "local", !ownLink);
  n.longQuery = ZB_CONFIG.goAnywhere && zbUrlExtraLength(url) > ZB_LONG_QUERY;
  if (mustAsk(n)) {
    const ok = await askUser({ kind: "site", url, origin, local: n.local, newSite: n.newSite, crossing: n.cross, longQuery: n.longQuery,
      ...seenZones(), ...sourcesOf(n), ...(addressKnown(origin) ? {} : { unresolved: true }) }, call);
    if (!ok) throw refusal(n, "open", tabUrl);
    allowed(n);
  }
  const zone = await checkAddress(n, "open", tabUrl, call);
  if (tooLate(call)) throw lateError(tabUrl);
  return zone;
}

// ZB-02: a page load zenbridge stopped in this tab, once. Only the site is named, never the address.
function throwIfBlocked(tabId, scope, origin, tabUrl) {
  const site = blocked.get(tabId);
  if (!site) return;
  blocked.delete(tabId);
  if (origin) remember(sites.read, origin);  // where a page tried to go is something it told Claude
  throw new ZbError("REFUSED", `zenbridge stopped this tab from going to ${site.slice(0, 200)}: the user hasn't allowed that site here. ${
    zbInScope(scope, site) ? "To go there, call navigate (or tab_open) with the address, which asks the user"
      : "It is outside the sites this tab may use; the user can take the tab back, go there, and hand it over again"}`, tabUrl);
}

// ------------------------------------------------------------- choke point
async function resolveArmedTab(tabId) {
  const scope = armed.get(tabId);
  if (!scope) throw new ZbError("NOT_ARMED", "tab is not armed (or does not exist); ask the user to arm it");
  let tab;
  try { tab = await browser.tabs.get(tabId); } catch (e) { disarm(tabId); throw new ZbError("NOT_ARMED", "tab is not armed (or does not exist)"); }
  const origin = zbOriginOf(tab.url);
  if (!zbInScope(scope, origin)) {
    throw new ZbError("OUT_OF_SCOPE", "armed tab is on an origin outside its scope; the user can Shift+click the toolbar button to add this site", tab.url);
  }
  return { tab, scope, origin, url: tab.url };
}

// A busy page or a window that isn't drawing (minimized, hidden workspace) can stall the browser APIs.
// Answer with a clear error well before the host's own timeout instead of hanging.
function withTimeout(promise, ms, message, ctx) {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new ZbError("TIMEOUT", message, ctx && ctx.url)), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

// Page functions that take a third "guard" argument: with it, they check the activity overlay themselves,
// right before and right after acting, in the same task as the action (ZB-11).
const GUARDED = new Set([zbClick, zbType, zbScroll, zbReadText, zbPage]);

async function inject(ctx, func, arg, ms = 8000) {
  const args = [arg, ctx.origin];
  if (ctx.guard && GUARDED.has(func)) args.push(true);
  const results = await withTimeout(
    browser.scripting.executeScript({ target: { tabId: ctx.tab.id, frameIds: [0] }, func, args }),
    ms, "the page did not respond in time (busy or frozen); the action may still happen", ctx);
  const r = results && results[0];
  if (!r || r.error || !r.result || typeof r.result !== "object") throw new ZbError("INTERNAL", "page script failed", ctx.url);
  if (r.result.ok !== true) {
    const code = PAGE_CODES.includes(r.result.code) ? r.result.code : "INTERNAL";
    throw new ZbError(code, String(r.result.message || "page refused").slice(0, 300), ctx.url);
  }
  return r.result;
}

function hookConsole(tabId) {
  resolveArmedTab(tabId).then((ctx) => inject(ctx, zbPage, { op: "consoleHook" }, 3000)).catch(ignore);
}

// Visual cue in the page before an action. With activity cues on, you must be able to see that Claude is
// acting: if the page hides or covers the overlay (or the cue can't run), the action is refused.
async function cue(ctx, arg, pause) {
  if (!ZB_CONFIG.showActivity) return;
  const r = await inject(ctx, zbShow, arg, 1500);
  if (!arg.hide && r.visible !== true) {
    const why = String(r.why || "").replace(/[^a-z0-9 ,-]/gi, "").slice(0, 80);
    throw new ZbError("REFUSED", `this page hides or covers zenbridge's activity overlay${why ? ` (${why})` : ""}, so Claude won't act on it`, ctx.url);
  }
  if (!arg.hide) ctx.guard = true;  // from now on the action checks the overlay itself, in its own task
  if (pause && ZB_CONFIG.cursorDelayMs > 0) await new Promise((r) => setTimeout(r, ZB_CONFIG.cursorDelayMs));
}
const quietCue = (ctx, arg) => cue(ctx, arg).catch(ignore);  // after an action, or hiding it for a screenshot

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const int = (v) => Math.max(0, Math.round(num(v)));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, num(v)));
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const REF = /^ref_[0-9]{1,7}$/;
// Finding 5: element tags in results are plain tag names; a page's custom element name could carry text to Claude.
const tagName = (t) => { const x = String(t || "").toLowerCase(); return /^[a-z][a-z0-9]{0,15}$/.test(x) ? x : "custom-element"; };
const UPLOAD_HOLD = 15000000;  // base64 characters held at once (10 MB of files)
// tabs.update/goBack/goForward resolve before the new page commits, so the next call would still see
// the old page. Wait (up to 5 s) until the URL changes, or a same-URL load starts and finishes.
async function settled(tabId, before) {
  let tab, loading = false;
  for (let i = 0; i < 50; i++) {
    tab = await browser.tabs.get(tabId);
    if (tab.status === "loading") loading = true;
    if (blocked.has(tabId) || (tab.url && tab.url !== before && tab.url !== "about:blank") || (loading && tab.status === "complete")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return tab;
}
const withoutTab = ({ tabId, ...rest }) => rest;
// Finding 2: links in read_tree output (href="...") go through the same URL redaction as everything else.
const redactHrefs = (tree, origin) => tree.replace(/ href=("(?:[^"\\\n]|\\.){0,600}")/g, (m, q) => {
  try {
    const href = JSON.parse(q);
    if (href.length < 300) rememberLink(origin, href);  // 300 = cut short by the page function
    return ` href=${JSON.stringify(zbRedactUrl(href).slice(0, 300))}`;
  } catch (e) { return " href=\"\""; }
});

// ZB-10: the site a load really ended on, if this tab may show it. A redirect elsewhere is something the site told Claude.
function openedAt(scope, origin, asked) {
  if (!origin || !zbInScope(scope, origin)) return {};
  if (origin !== asked) remember(sites.read, asked);
  return { origin };
}

// tab_open's load: wait (up to 5 s) for the page, so the next action doesn't hit a blank or half-loaded tab, then arm it.
async function openIn(tabId, url, origin, scope) {
  await browser.tabs.update(tabId, { url });
  let tab = null;
  for (let i = 0; i < 50; i++) {
    tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || blocked.has(tabId) || !pending.has(tabId) || (tab.status !== "loading" && tab.url && tab.url !== "about:blank")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!tab) throw new ZbError("REFUSED", "the new tab was closed while it was loading");
  if (blocked.has(tabId)) {  // it answered with a redirect to a site you haven't allowed, or from a local address
    await browser.tabs.remove(tabId).catch(ignore);
    throwIfBlocked(tabId, scope, origin);
  }
  let isArmed = false;
  // origin is already user-approved (zbOpenAllowed); still require the host grant from their click, and that Claude
  // wasn't turned off meanwhile (which empties pending).
  if (ZB_CONFIG.autoArmOpened && await browser.permissions.contains({ origins: [zbHostPattern(origin)] }) && pending.has(tabId)) {
    arm(tabId, scope, session ? sessionStartedAt : Math.max(0, ...armedAt.values()));
    setBadge(tabId, tab.url);
    setGrouped(tabId, true);
    isArmed = true;
  }
  return { tabId, armed: isArmed, ...(isArmed ? openedAt(scope, zbOriginOf(tab.url), origin) : {}),
    note: isArmed ? "tab opened and armed: you can act on it now"
      : "tab is UNARMED (no session yet): ask the user to click the zenbridge button on a new tab or press Alt+Shift+C" };
}

const TOOLS = {
  async tabs_list() {
    const tabs = [];
    for (const [tabId, scope] of [...armed]) {
      let tab;
      try { tab = await browser.tabs.get(tabId); } catch (e) { disarm(tabId); continue; }
      const origin = zbOriginOf(tab.url);
      const inScope = zbInScope(scope, origin);
      const zone = zoneOf(origin);
      // Finding 2: listing tabs is reading them. Once Claude has worked in the other zone, a tab's title and URL
      // (a Jupyter ?token=, an admin page's name) stay hidden until you allow that crossing; only its zone shows.
      const hidden = crossing.touched.has(zone === "local" ? "public" : "local") && !crossing.approved.has(zbCrossingKey(origin, zone === "local"));
      // Out-of-scope pages may carry secrets in URL/title: report only that the tab left scope.
      const show = inScope && !hidden;
      if (show) remember(sites.read, origin);
      tabs.push({ tabId, title: show ? String(tab.title || "").slice(0, 200) : "",
        url: show ? zbRedactUrl(tab.url) : "", active: !!tab.active, inScope, ...(inScope ? { zone } : {}) });
    }
    return { tabs, session };
  },
  async tab_switch(a, ctx) {
    // Finding 8: only the tab within its window. Raising and focusing the window would send your next key
    // presses, meant for another app, into a page Claude controls.
    await browser.tabs.update(ctx.tab.id, { active: true });
    return { tabId: ctx.tab.id };
  },
  async tab_open(a, ctx, call) {
    const origin = zbOriginOf(a.url);
    // Local addresses only while Claude is on (a session the user started), so a tab handed over on a
    // public site can't be used to reach them; otherwise only origins an armed tab already has.
    const openable = ZB_CONFIG.goAnywhere ? ["*"] : session ? ZB_CONFIG.allowlist : [];
    if (!zbOpenAllowed(origin, openable, armed.values())) {
      throw new ZbError("OUT_OF_SCOPE", ZB_CONFIG.goAnywhere ? "this site cannot be opened (add-on store)"
        : "tab_open is limited to origins already in an armed tab's scope, plus local addresses while Claude is on");
    }
    const zone = await checkDestination(a.url, undefined, call);
    crossing.touched.add(zone);
    // ZB-08: an empty tab first, so its very first request already goes through the checks an armed tab's do.
    const tab = await browser.tabs.create({ url: "about:blank", active: true });
    const scope = zbNewScope(origin, ZB_CONFIG);
    pending.set(tab.id, scope);
    try { return await openIn(tab.id, a.url, origin, scope); } finally {
      pending.delete(tab.id);
      if (!armed.has(tab.id)) forgetTab(tab.id);
    }
  },
  async tab_close(a, ctx) {
    await browser.tabs.remove(ctx.tab.id);
    disarm(ctx.tab.id);
    return { tabId: ctx.tab.id };
  },
  async navigate(a, ctx, call) {
    const before = ctx.tab.url;
    if (a.history) {
      // Finding 6: history can land anywhere in the tab's past. Once Claude has been on both public sites and
      // local addresses, going back or forward is your call first; wherever it lands is checked again after.
      if (crossing.touched.has("public") && crossing.touched.has("local") && !crossing.approved.has(`history ${ctx.tab.id}`)) {
        const ok = await askUser({ kind: "history", origin: ctx.origin, direction: a.history }, call);
        if (!ok) {
          throw new ZbError("REFUSED", `the user did not allow Claude to go ${a.history} in this tab: Claude has worked on both `
            + "public sites and local addresses, so history could cross between them (no answer within 60 s counts as no)", ctx.url);
        }
        crossing.approved.add(`history ${ctx.tab.id}`);
      }
      await (a.history === "back" ? browser.tabs.goBack(ctx.tab.id) : browser.tabs.goForward(ctx.tab.id));
      const tab = await settled(ctx.tab.id, before);
      const landed = zbOriginOf(tab.url);
      throwIfBlocked(ctx.tab.id, ctx.scope, null, ctx.url);
      if (landed && landed !== ctx.origin && zbInScope(ctx.scope, landed)) {
        try { await checkPage({ tab, scope: ctx.scope, origin: landed, url: tab.url }, "read_page", call); } catch (e) {
          // Not allowed: step back to where it was, and say so.
          await (a.history === "back" ? browser.tabs.goForward(ctx.tab.id) : browser.tabs.goBack(ctx.tab.id)).catch(ignore);
          throw e;
        }
      }
      // Report where history landed, but never the URL of a page outside this tab's scope.
      const shown = zbInScope(ctx.scope, landed);
      if (shown) remember(sites.read, landed);
      const url = shown ? zbRedactUrl(tab.url) : "(a page outside this tab's scope)";
      return { tabId: ctx.tab.id, url, ...openedAt(ctx.scope, landed, landed) };
    }
    if (!zbInScope(ctx.scope, zbOriginOf(a.url))) throw new ZbError("OUT_OF_SCOPE", "target origin is not in this tab's scope", ctx.url);
    await checkDestination(a.url, ctx.url, call);
    await browser.tabs.update(ctx.tab.id, { url: a.url });
    const tab = await settled(ctx.tab.id, before);
    throwIfBlocked(ctx.tab.id, ctx.scope, zbOriginOf(a.url), ctx.url);  // it answered with a redirect to a site you haven't allowed
    return { tabId: ctx.tab.id, url: zbRedactUrl(a.url), ...openedAt(ctx.scope, zbOriginOf(tab.url), zbOriginOf(a.url)) };
  },
  async reload(a, ctx, call) {
    const todo = [];
    for (const [tabId, scope] of [...armed]) {
      let tab;
      try { tab = await browser.tabs.get(tabId); } catch (e) { disarm(tabId); continue; }
      if (!zbInScope(scope, zbOriginOf(tab.url)) || !zbGlobMatch(a.urlPattern, zbRedactUrl(tab.url))) continue;  // the URL Claude is shown (ZB-09)
      todo.push(tab);
    }
    // Finding 6: reloading a page is acting on it, so each tab's site is checked like for any other tool call. ZB-12: one
    // window names every site that needs your OK; if you say no, nothing is reloaded. These pages are already loaded, so
    // looking their names up first tells nobody anything. Tabs in one reload don't count as crossings of each other.
    const needs = new Map();
    for (const tab of todo) {
      const origin = zbOriginOf(tab.url);
      if (!needs.has(origin)) needs.set(origin, needsOf(origin, (await resolveZone(origin)) === "local", false));
    }
    const ask = [...needs.values()].filter(mustAsk);
    if (ask.length) {
      const ok = await askUser({ kind: "reload", origin: ask[0].origin, sites: ask.slice(0, 20).map(({ origin, local, newSite, cross }) => ({ origin, local, newSite, cross })),
        more: Math.max(0, ask.length - 20), ...seenZones() }, call);
      if (!ok) throw refusal(ask[0], "reload", undefined);
      for (const n of ask) allowed(n);
      for (const tab of todo) {
        const now = await resolveArmedTab(tab.id);  // it may have moved on while you decided
        if (now.origin !== zbOriginOf(tab.url)) throw new ZbError("REFUSED", "a page changed while waiting for the user; nothing was reloaded", now.url);
      }
    }
    if (tooLate(call)) throw lateError();
    const reloaded = [];
    for (const tab of todo) {
      await browser.tabs.reload(tab.id, { bypassCache: !!a.bypassCache });
      reloaded.push(tab.id);
    }
    for (const n of needs.values()) crossing.touched.add(n.local ? "local" : "public");
    return { reloaded };
  },
  async screenshot(a, ctx) {
    if (ctx.tab.discarded) throw new ZbError("REFUSED", "tab is discarded (unloaded); switch to it first", ctx.url);
    const m = await inject(ctx, zbPageMetrics, { fullPage: !!a.fullPage });
    // In go-anywhere mode every origin is in scope, so framed content reveals nothing out of scope.
    if (!ctx.scope.has("*") && m.foreignFrames !== 0) {
      throw new ZbError("REFUSED", FRAMES_REFUSED, ctx.url);
    }
    const vw = int(m.vw), vh = int(m.vh), dw = int(m.dw), dh = int(m.dh);
    const g = a.region;
    if (g && (g.x >= vw || g.y >= vh)) throw new ZbError("INVALID", "region starts outside the viewport", ctx.url);
    const opts = a.fullPage
      ? { format: "jpeg", quality: 80, scale: 1, rect: { x: 0, y: 0, width: Math.min(dw, 1280), height: Math.min(dh, 8000) } }
      : g  // rect is in page coordinates; scale 2 zooms the region in
        ? { format: "png", scale: 2, rect: { x: num(m.scrollX) + g.x, y: num(m.scrollY) + g.y, width: Math.min(g.width, vw - g.x), height: Math.min(g.height, vh - g.y) } }
        : { format: "png", scale: 1 };  // scale is device px per CSS px: 1 => image px == CSS px
    await quietCue(ctx, { hide: true });  // keep the overlay out of the image
    let dataUrl;
    try {
      dataUrl = await withTimeout(browser.tabs.captureTab(ctx.tab.id, opts), 15000,
        "the tab did not render in time (is the window minimized or the tab in another workspace?); try tab_switch, or ask the user to bring the window forward, then screenshot again", ctx);
    } finally { await quietCue(ctx, { kind: "glow" }); }
    // ZB-04: if the tab went to another site while it was captured, the image may show that one: throw it away.
    const now = await resolveArmedTab(ctx.tab.id);
    if (now.origin !== ctx.origin) throw new ZbError("REFUSED", "the page changed site during the screenshot, so the image was thrown away", now.url);
    // ZB-05: and the same for a frame that wasn't there (or wasn't checked) before it.
    const after = await foreignFrames(ctx.tab.id, ctx.origin);
    const known = new Set((ctx.frames || []).map((f) => f.origin));
    if (!after || after.unknown || (after.data && !ctx.scope.has("*")) || after.sites.some((o) => !known.has(o))) {
      throw new ZbError("REFUSED", "another site's frame appeared in the page during the screenshot, so the image was thrown away", now.url);
    }
    const mime = a.fullPage ? "image/jpeg" : "image/png";
    const prefix = `data:${mime};base64,`;
    if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix)) throw new ZbError("INTERNAL", "unexpected capture format", ctx.url);
    return { mimeType: mime, data: dataUrl.slice(prefix.length),
      width: a.fullPage ? opts.rect.width : g ? Math.round(opts.rect.width * 2) : vw,
      height: a.fullPage ? opts.rect.height : g ? Math.round(opts.rect.height * 2) : vh,
      ...(g ? { scale: 2 } : {}),
      scrollX: num(m.scrollX), scrollY: num(m.scrollY), viewport: { width: vw, height: vh },
      document: { width: dw, height: dh }, truncated: !!a.fullPage && (dw > 1280 || dh > 8000) };
  },
  async read_page(a, ctx) {
    const r = await inject(ctx, zbReadText, { maxChars: a.maxChars || 20000 });
    const links = (Array.isArray(r.links) ? r.links : []).slice(0, 100)
      .filter((l) => l && typeof l.text === "string" && typeof l.href === "string" && zbOriginOf(l.href));
    for (const l of links) if (l.href.length < 2048) rememberLink(ctx.origin, l.href);
    const shown = links
      .map((l) => ({ text: l.text.slice(0, 120), href: zbRedactUrl(l.href) }));
    return { title: String(r.title || "").slice(0, 200), url: zbRedactUrl(ctx.url),
      text: String(r.text || "").slice(0, a.maxChars || 20000), truncated: !!r.truncated, links: shown };
  },
  async click(a, ctx) {
    const r = await inject(ctx, zbClick, withoutTab(a));
    return { tag: tagName(r.tag), text: String(r.text).slice(0, 200) };
  },
  async type(a, ctx) {
    const info = await inject(ctx, zbFieldInfo, { selector: a.selector, ref: a.ref });
    if (info.found && zbIsSensitiveField(info.tag, info.type, info.autocomplete, info.label)) {
      throw new ZbError("REFUSED", "refusing to type into a password, one-time-code, card, PIN, account number, recovery code, key, secret or token field", ctx.url);
    }
    const r = await inject(ctx, zbType, withoutTab(a));
    return { tag: tagName(r.tag), typed: Math.min(int(r.typed), 10000),
      method: ["insertText", "beforeinput", "setter", "none"].includes(r.method) ? r.method : "none" };
  },
  async inject_css(a, ctx) {
    const tabId = ctx.tab.id;
    if (a.clear) { await clearCss(tabId); return { tabId, active: 0 }; }
    const problem = zbCssProblem(a.css);
    if (problem) throw new ZbError("REFUSED", problem, ctx.url);
    const list = injectedCss.get(tabId) || [];
    if (list.length >= 20) throw new ZbError("REFUSED", "20 stylesheets already added; use clear:true first", ctx.url);
    await browser.scripting.insertCSS({ target: { tabId, frameIds: [0] }, css: a.css });
    list.push(a.css);
    injectedCss.set(tabId, list);
    try { await resolveArmedTab(tabId); } catch (e) { await clearCss(tabId); throw e; }  // navigated away meanwhile
    return { tabId, active: list.length };
  },
  async scroll(a, ctx) {
    const r = await inject(ctx, zbScroll, withoutTab(a));
    return { scrollX: clamp(r.scrollX, -1000000, 100000000), scrollY: clamp(r.scrollY, -1000000, 100000000),
      target: r.target === "element" ? "element" : "page" };
  },
  async read_tree(a, ctx) {
    const max = a.maxChars || 50000;
    const r = await inject(ctx, zbPage, { op: "tree", filter: a.filter || "all", depth: a.depth || 30, ref: a.ref, maxChars: max });
    return { title: str(r.title, 200), url: zbRedactUrl(ctx.url), tree: str(redactHrefs(str(r.tree, max), ctx.origin), max), truncated: !!r.truncated,
      nodes: Math.min(int(r.nodes), 1000000) };
  },
  async find(a, ctx) {
    const r = await inject(ctx, zbPage, { op: "find", query: a.query });
    const matches = (Array.isArray(r.matches) ? r.matches : []).slice(0, 20).filter((m) => m && REF.test(m.ref))
      .map((m) => ({ ref: m.ref, role: str(m.role, 40), name: str(m.name, 200), x: clamp(m.x, -1000000, 1000000),
        y: clamp(m.y, -1000000, 100000000), inView: !!m.inView }));
    return { matches, more: !!r.more };
  },
  async hover(a, ctx) {
    const r = await inject(ctx, zbPage, { op: "hover", ...withoutTab(a) });
    return { tag: tagName(r.tag), text: str(r.text, 200) };
  },
  async drag(a, ctx) {
    const r = await inject(ctx, zbPage, { op: "drag", from: a.from, to: a.to });
    await quietCue(ctx, { kind: "hover", ...a.to });
    return { tag: tagName(r.tag), text: str(r.text, 200), html5: !!r.html5 };
  },
  async key(a, ctx) {
    const r = await inject(ctx, zbPage, { op: "key", ...withoutTab(a) });
    return { tag: tagName(r.tag), pressed: Math.min(int(r.pressed), 100000) };
  },
  async form_input(a, ctx) {
    const r = await inject(ctx, zbPage, { op: "form", ...withoutTab(a) });
    return { tag: tagName(r.tag), kind: ["select", "checkbox", "radio", "text", "editable"].includes(r.kind) ? r.kind : "text",
      applied: !!r.applied };
  },
  async wait_for(a, ctx) {
    const seconds = a.seconds === undefined ? 3 : a.seconds;
    if (a.selector === undefined && a.text === undefined) {
      if (seconds > 0) await new Promise((r) => setTimeout(r, seconds * 1000));
      await resolveArmedTab(ctx.tab.id);
      return { met: true, waited: seconds };
    }
    const r = await inject(ctx, zbPage, { op: "wait", selector: a.selector, text: a.text, gone: !!a.gone, seconds }, seconds * 1000 + 3000);
    return { met: !!r.met, waited: clamp(r.waited, 0, 60) };
  },
  async resize_window(a, ctx) {
    const win = await browser.windows.get(ctx.tab.windowId);
    if (win && win.state && win.state !== "normal") await browser.windows.update(ctx.tab.windowId, { state: "normal" });
    const w = await browser.windows.update(ctx.tab.windowId, { width: a.width, height: a.height });
    return { width: Math.min(int(w && w.width), 100000), height: Math.min(int(w && w.height), 100000) };
  },
  async console_messages(a, ctx) {
    consoleTabs.add(ctx.tab.id);
    const r = await inject(ctx, zbPage, { op: "consoleRead", filter: a.filter || "", onlyErrors: !!a.onlyErrors, clear: !!a.clear, limit: a.limit || 100 });
    const levels = ["log", "info", "warn", "error", "debug", "exception"];
    const messages = (Array.isArray(r.messages) ? r.messages : []).slice(-500).filter((m) => m && levels.includes(m.level))
      .map((m) => ({ level: m.level, text: str(m.text, 2000), time: clamp(m.time, 0, 1e15) }));
    const capturing = !!r.capturing;
    return { messages, capturing, note: capturing
      ? "Captured since the first console_messages call for this tab, and from each later page load (load-time messages may be missed)."
      : "Console capture is not available on this page." };
  },
  async network_requests(a, ctx) {
    const rec = net.get(ctx.tab.id);
    let list = rec ? rec.list.filter((e) => zbInScope(ctx.scope, e.doc)) : [];
    if (a.urlPattern) list = list.filter((e) => e.url.includes(a.urlPattern));
    const requests = list.slice(-(a.limit || 100)).map(({ doc, ...e }) => e);
    if (a.clear && rec) rec.list = [];
    return { requests };
  },
  async upload_chunk(a) {
    if (!session && armed.size === 0) throw new ZbError("NOT_ARMED", "Claude is off: no tab is armed");
    const now = Date.now();
    for (const [id, u] of uploads) if (now - u.t > 120000) uploads.delete(id);
    let u = uploads.get(a.uploadId);
    if (!u) {
      uploads.set(a.uploadId, u = { parts: new Array(a.total).fill(null), total: a.total, name: a.name, folder: a.folder, mimeType: a.mimeType,
        modified: a.modified, detected: a.detected, got: 0, t: now });
    }
    if (u.total !== a.total || u.name !== a.name || u.folder !== a.folder || u.mimeType !== a.mimeType || u.modified !== a.modified
      || u.detected !== a.detected || a.index >= a.total) {
      uploads.delete(a.uploadId);
      throw new ZbError("INVALID", "inconsistent upload piece");
    }
    let held = 0;
    for (const x of uploads.values()) for (const p of x.parts) held += p ? p.length : 0;
    if (held + a.data.length > UPLOAD_HOLD) { uploads.delete(a.uploadId); throw new ZbError("REFUSED", "uploads are limited to 10 MB at a time"); }
    if (u.parts[a.index] === null) u.got++;
    u.parts[a.index] = a.data;
    u.t = now;
    return { received: u.got };
  },
  async file_upload(a, ctx, call) {
    const files = [];
    for (const id of a.uploads) {
      const u = uploads.get(id);
      if (!u || u.got !== u.total) throw new ZbError("INVALID", "upload incomplete or expired; try again", ctx.url);
      files.push({ name: u.name, folder: u.folder, mimeType: u.mimeType, modified: u.modified, detected: u.detected, data: u.parts.join("") });
    }
    for (const id of a.uploads) uploads.delete(id);
    // ZB-7: Claude picked these files, maybe on a page's say-so. You decide whether this site gets them.
    // Finding 4: when the file was last changed and what its first bytes say it is, so a renamed key file or a
    // copy made a minute ago stands out.
    const sizes = files.map((f) => ({ name: f.name, folder: f.folder, bytes: Math.floor(f.data.length * 3 / 4) - (f.data.match(/=*$/)[0].length),
      modified: f.modified, detected: f.detected }));
    // ZB-12: this window also covers a site you haven't allowed yet, and the public/local line.
    const n = needsOf(ctx.origin, zoneByCache(ctx.origin) === "local", false);
    const ok = await askUser({ kind: "upload", origin: ctx.origin, files: sizes, ...(n.newSite ? { newSite: true } : {}),
      ...(n.cross ? { cross: true, local: n.local, ...seenZones() } : {}) }, call);
    if (!ok) {
      throw new ZbError("REFUSED", "the user did not allow this upload: zenbridge asks before every upload "
        + "(no answer within 60 s counts as no)", ctx.url);
    }
    allowed(n);
    crossing.touched.add(await checkAddress(n, "upload to", ctx.url, call));
    const now = await resolveArmedTab(ctx.tab.id);  // the tab may have moved on while you decided
    if (now.origin !== ctx.origin) throw new ZbError("REFUSED", "the page changed while waiting for the user; nothing was uploaded", now.url);
    if (tooLate(call)) throw lateError(ctx.url);
    const { tabId, uploads: _ids, ...target } = a;
    await cue(now, { kind: "type", selector: target.selector, ref: target.ref, x: target.x, y: target.y }, false);  // shown again after the wait
    const r = await inject(now, zbPage, { op: "upload", ...target, files: files.map(({ name, mimeType, data }) => ({ name, mimeType, data })) }, 12000);  // the page never learns where
    return { files: Math.min(int(r.files), 10), bytes: Math.min(int(r.bytes), 100000000), target: r.target === "drop" ? "drop" : "input",
      origin: str(ctx.origin, 2048) };
  },
};

// Activity cue per tool: a cursor/highlight on the target, a glow only, or nothing (file_upload shows its own, after you answer).
const CUES = { click: "click", hover: "hover", drag: "hover", type: "type", key: "type", form_input: "type",
  scroll: "scroll", read_page: "glow", read_tree: "glow", find: "glow", inject_css: "glow", wait_for: "glow" };

// Tools that never touch the page they are given: navigate checks its target instead, and switching to or closing a
// tab asks nothing (and approves nothing).
const NO_PAGE = ["tab_switch", "tab_close", "navigate"];
// ZB-04: tools that can't put anything into a page. Every other tool with a tabId could carry what Claude read on
// another site into this one, so it asks (navigate and file_upload in their own windows).
const DELIVERS_NOTHING = ["read_page", "read_tree", "find", "screenshot", "console_messages", "network_requests", "wait_for", "tab_switch", "tab_close"];
// Tools whose result tells Claude nothing about the page. All others count as reading the site, before they run:
// even an error can say something about it.
const TELLS_NOTHING = [...NO_PAGE, "inject_css", "resize_window"];

// validate -> resolve tab -> check armed -> check scope -> ask you if needed (checkPage) -> cue -> perform -> validate result -> return
async function handleRequest(msg) {
  await settingsReady;
  const id = msg && typeof msg.id === "string" && /^[0-9a-f]{16,64}$/.test(msg.id) ? msg.id : NO_ID;
  const fail = (code, message, tabUrl) => {
    const out = { v: 1, id, ok: false, error: { code, message: String(message).slice(0, 500) } };
    if (typeof tabUrl === "string") out.tabUrl = tabUrl.slice(0, 2048);
    return out;
  };
  expireOld();
  const err = zbValidateRequest(ZB_SCHEMA, msg);
  if (err) return fail("INVALID", err);
  if (!ZB_SCHEMA.tools[msg.tool]["x-internal"]) {  // upload pieces are part of one file_upload
    const L = ZB_SCHEMA.limits;
    if (paused) {
      return fail("PAUSED", "zenbridge paused Claude after too many actions in a short time; the user must click the "
        + "zenbridge toolbar button to let it continue");
    }
    const r = zbRateCap(callTimes, Date.now(), L.actionCap, L.actionCapWindowSeconds * 1000);
    callTimes = r.times;
    if (r.over) {
      setPaused(true);
      return fail("PAUSED", `the action limit was just reached (more than ${L.actionCap} tool calls in `
        + `${Math.round(L.actionCapWindowSeconds / 60)} minutes), so zenbridge paused Claude; the user must click the `
        + "zenbridge toolbar button to let it continue");
    }
  }
  for (const x of [msg.args, msg.args.from, msg.args.to]) {  // ZB-09
    const why = x && typeof x.selector === "string" && zbSelectorProblem(x.selector);
    if (why) return fail("REFUSED", why);
  }
  let ctx = null;
  const call = newCall();
  try {
    if (Object.hasOwn(msg.args, "tabId")) ctx = await resolveArmedTab(msg.args.tabId);
    if (ctx && !NO_PAGE.includes(msg.tool)) {
      throwIfBlocked(ctx.tab.id, ctx.scope, ctx.origin, ctx.url);
      if (msg.tool !== "file_upload") ctx = await checkPage(ctx, msg.tool, call, msg.args);  // that one always asks, in its own window
      if (tooLate(call)) throw lateError(ctx.url);
    }
    if (ctx && msg.tool === "navigate") blocked.delete(ctx.tab.id);  // it asks about its own target
    if (ctx && !TELLS_NOTHING.includes(msg.tool)) remember(sites.read, ctx.origin);
    if (ctx) startWork(ctx.tab.id, ctx.url);
    const kind = ctx && CUES[msg.tool];
    if (kind) {
      const a = msg.tool === "drag" ? msg.args.from : msg.args;
      await cue(ctx, kind === "glow" ? { kind } : { kind, selector: a.selector, ref: a.ref, x: a.x, y: a.y }, kind !== "glow");
    }
    const result = await TOOLS[msg.tool](msg.args, ctx, call);
    const rerr = zbValidateResult(ZB_SCHEMA, msg.tool, result);
    if (rerr) return fail("INTERNAL", `unexpected result (${rerr})`, ctx && ctx.url);
    const out = { v: 1, id, ok: true, result };
    if (ctx) out.tabUrl = String(ctx.url).slice(0, 2048);
    return out;
  } catch (e) {
    if (e instanceof ZbError) return fail(e.code, e.message, e.tabUrl);
    return fail("INTERNAL", (e && e.message) || "error", ctx && ctx.url);
  } finally {
    if (ctx) endWork(ctx.tab.id);
  }
}

// ---------------------------------------------------------- native messaging
let port = null;
let backoffMs = 1000;
let connectedAt = 0;

function connect() {
  connectedAt = Date.now();
  port = browser.runtime.connectNative(ZB_CONFIG.hostName);
  const p = port;
  setTimeout(() => { if (port === p && hostStatus !== "connected") { hostStatus = "connected"; setGlobalBadge(); } }, 3000);
  port.onMessage.addListener(async (msg) => {
    const p = port;
    const resp = await handleRequest(msg);
    if (p === port && p) p.postMessage(resp);
  });
  port.onDisconnect.addListener((dp) => {
    const why = String((dp && dp.error && dp.error.message) || "");
    hostStatus = /no such native application|not found|manifest/i.test(why) ? "missing" : "disconnected";
    setGlobalBadge();
    port = null;
    if (Date.now() - connectedAt > 10000) backoffMs = 1000;
    setTimeout(connect, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30000);
  });
}

connect();
