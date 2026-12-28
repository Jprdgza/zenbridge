"use strict";
// Loads the real extension scripts into a vm with a fake `browser` and drives the choke point.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const vm = require("node:vm");
const fs = require("node:fs");
const EXT = path.join(__dirname, "..", "..", "extension");
const plain = (x) => JSON.parse(JSON.stringify(x, (k, v) => (Object.prototype.toString.call(v) === "[object Set]" ? [...v] : v)));
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));

// Default: restricted mode (goAnywhere false). Pass goAnywhere: true for the shipped config.
// confirm: how "you" answer zenbridge's Allow window: "allow", "deny", or "ignore" (never answer).
function load({ grant = true, page = {}, hasPermission = true, goAnywhere = false, alwaysOn = false, stored = undefined, hang = [],
  sessionStartedAt = Date.now(), confirm = "allow", dns = {}, onLoad = null, onCapture = null, frames = null } = {}) {
  const self = {};  // what load() returns; onLoad and onCapture get it to act like the network or the page
  const calls = [];
  const guards = [];  // [page function, guard argument] per injection (ZB-11)
  const kept = sessionStartedAt ? { sessionStartedAt } : {};  // storage.local besides settings
  const on = {};
  const ev = (name) => ({ addListener: (f) => { on[name] = f; } });
  const tabs = {
    1: { url: "http://localhost:3000/app", title: "Dev app", active: true, windowId: 1 },
    2: { url: "https://bank.example/accounts", title: "Bank (unarmed)", active: false, windowId: 1 },
    3: { url: "https://github.com/x", title: "GitHub", active: false, windowId: 1 },
  };
  const port = { posted: [], postMessage(m) { this.posted.push(m); }, onMessage: ev("message"), onDisconnect: ev("disconnect") };
  const browser = {
    browserAction: { onClicked: ev("click"), setBadgeText: async (o) => calls.push(["badge", o.tabId, o.text]),
      setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {}, setTitle: async (o) => calls.push(["title", o.tabId]) },
    storage: { local: { get: async () => ({ settings: stored, ...kept }), set: async (o) => { Object.assign(kept, o); },
      remove: async (k) => { delete kept[k]; } }, onChanged: ev("storage") },
    tabs: {
      onUpdated: ev("updated"), onRemoved: ev("removed"),
      get: async (id) => { if (!tabs[id]) throw new Error("no such tab"); return { ...tabs[id], id }; },
      update: async (id, p) => { calls.push(["update", id, p]); if (p.url) { tabs[id].url = p.url; if (onLoad) onLoad(self, id, p.url); } },
      create: async (p) => { calls.push(["create", p.url]); tabs[50] = { url: p.url, title: "", windowId: 1 }; return { id: 50 }; },
      remove: async (id) => { calls.push(["remove", id]); delete tabs[id]; },
      reload: async (id) => calls.push(["reload", id]),
      goBack: async (id) => { calls.push(["goBack", id]); if (tabs[id].backTo) tabs[id].url = tabs[id].backTo; },
      goForward: async (id) => { calls.push(["goForward", id]); if (tabs[id].forwardTo) tabs[id].url = tabs[id].forwardTo; },
      group: async (o) => { calls.push(["group", plain(o)]); return 7; },
      ungroup: async (id) => calls.push(["ungroup", id]),
      captureTab: async (id, o) => { if (hang.includes("capture")) return new Promise(() => {}); calls.push(["capture", id, plain(o)]); if (onCapture) onCapture(self); return o.format === "png" ? "data:image/png;base64,QUJD" : "data:image/jpeg;base64,QUJD"; },
    },
    windows: { get: async (id) => ({ id, state: "maximized" }), onRemoved: ev("windowRemoved"),
      update: async (id, p) => { calls.push(["windows.update", id, plain(p)]); return { id, width: p.width || 1, height: p.height || 1 }; },
      create: async (p) => {
        const qid = p.url.split("#")[1];
        const details = JSON.parse(ctx.zbConfirmDetails(qid));
        calls.push(["confirm", details]);
        asked.push(details);
        const answer = Array.isArray(confirm) ? confirm.shift() || "deny" : confirm;  // a list answers in order
        if (answer !== "ignore") setImmediate(() => ctx.zbConfirmAnswer(qid, answer === "allow"));
        return { id: 900 + asked.length };
      },
      remove: async (id) => calls.push(["windows.remove", id]) },
    webRequest: { onBeforeRequest: ev("beforeRequest"), onCompleted: ev("completed"), onErrorOccurred: ev("netError"),
      onHeadersReceived: ev("headers"), onResponseStarted: ev("responseStarted") },
    // dns: { host: [addresses] | "fail" }; anything else resolves to a public address.
    dns: { resolve: async (h) => { calls.push(["dns", h]); if (dns[h] === "fail") throw new Error("NS_ERROR_UNKNOWN_HOST"); return { addresses: dns[h] || ["93.184.216.34"], isTRR: false }; } },
    webNavigation: { getAllFrames: async ({ tabId }) => (frames ? frames(tabId) : [{ frameId: 0, parentFrameId: -1, url: tabs[tabId].url }]) },
    tabGroups: { update: async (gid, p) => calls.push(["tabGroups.update", gid, plain(p)]) },
    commands: { onCommand: ev("command") },
    permissions: { onAdded: ev("permAdded"), onRemoved: ev("permRemoved"), request: (p) => { calls.push(["permissions.request", plain(p.origins)]); return Promise.resolve(grant); },
      contains: async () => hasPermission, getAll: async () => ({ origins: ["<all_urls>"] }),
      remove: async (p) => { calls.push(["permissions.remove", plain(p.origins)]); } },
    scripting: { // hang: [funcName] never resolves, like a frozen page
      insertCSS: async ({ target, css }) => { calls.push(["insertCSS", target.tabId, plain(target.frameIds), css]); },
      removeCSS: async ({ target, css }) => { calls.push(["removeCSS", target.tabId, css]); },
      executeScript: async ({ target, func, args }) => {
      if (hang.includes(func.name)) return new Promise(() => {});
      calls.push(["exec", target.tabId, func.name, plain(target.frameIds), plain(args[0])]);
      guards.push([func.name, args.length > 2 ? args[2] : null]);
      const r = func.name === "zbShow" && !(func.name in page) ? { ok: true, visible: true } : page[func.name];
      return [{ result: typeof r === "function" ? r(args[0]) : r }];
    } },
    runtime: { getURL: (p) => `moz-extension://zb/${p}`, onInstalled: ev("installed"),
      connectNative: (name) => { calls.push(["connectNative", name]); return port; } },
  };
  const timers = hang.length ? { setTimeout: (f, ms) => { const t = setTimeout(f, ms); if (ms > 30000) t.unref(); return t; }, clearTimeout }  // hour-long ones must not keep node alive
    : { setTimeout: () => 0, clearTimeout: () => {} };
  const asked = [];  // what the Allow window showed, in order
  const ctx = vm.createContext({ browser, URL, crypto, ...timers, console });
  for (const f of manifest.background.scripts) {
    let src = fs.readFileSync(path.join(EXT, f), "utf8");
    if (f === "background.js" && hang.length) src = src.replace(/15000/g, "60").replace(/ms = 8000/g, "ms = 40").replace(/, 1500\)/g, ", 20)");
    if (f === "config.js") src = src.replace(/goAnywhere: (true|false)/, `goAnywhere: ${goAnywhere}`).replace(/cursorDelayMs: \d+/, "cursorDelayMs: 0")
      .replace(/alwaysOn: (true|false)/, `alwaysOn: ${alwaysOn}`);
    vm.runInContext(src, ctx, { filename: f });
  }
  let n = 0;
  const call = async (tool, args) => plain(await ctx.handleRequest({ v: 1, id: (++n).toString(16).padStart(32, "0"), tool, args }));
  const armed = () => vm.runInContext("armed", ctx);
  const click = async (tabId, shift) => {
    on.click({ ...tabs[tabId], id: tabId }, { modifiers: shift ? ["Shift"] : [], button: 0 });
    await new Promise((r) => setImmediate(r));
  };
  return Object.assign(self, { ctx, calls, on, tabs, port, call, armed, click, kept, asked, guards });
}

test("connects to the native host by name on startup", () => {
  const { calls } = load();
  assert.ok(calls.some((c) => c[0] === "connectNative" && c[1] === "zenbridge"));
});

test("nothing is visible or touchable before arming", async () => {
  const b = load();
  assert.deepStrictEqual((await b.call("tabs_list", {})).result.tabs, []);
  for (const [tool, args] of [["screenshot", { tabId: 2 }], ["click", { tabId: 2, selector: "a" }], ["tab_close", { tabId: 2 }],
                              ["navigate", { tabId: 2, url: "https://bank.example/x" }], ["tab_switch", { tabId: 999 }]]) {
    const r = await b.call(tool, args);
    assert.strictEqual(r.error.code, "NOT_ARMED", tool);
    assert.strictEqual(r.tabUrl, undefined, "never leak an unarmed tab's URL");
  }
  assert.ok(!b.calls.some((c) => ["exec", "capture", "remove", "update"].includes(c[0])));
  assert.deepStrictEqual((await b.call("reload", { urlPattern: "*" })).result.reloaded, []);
});

test("toolbar click: permissions.request is the first, synchronous call; then armed with allowlist", async () => {
  const b = load();
  const before = b.calls.length;
  b.on.click({ ...b.tabs[1], id: 1 });  // no await: request must already have happened
  assert.deepStrictEqual(b.calls[before], ["permissions.request",
    ["http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*", "<all_urls>"]]);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(plain(b.armed().get(1)), ["http://localhost:3000", "http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[1] === 1 && c[2] === "ON"));
  const list = (await b.call("tabs_list", {})).result.tabs;
  assert.deepStrictEqual(list.map((t) => t.tabId), [1]);
});

test("denied permission leaves the tab unarmed; non-http pages are refused", async () => {
  const b = load({ grant: false });
  await b.click(1);
  assert.strictEqual(b.armed().size, 0);
  const c = load({ grant: false });
  c.tabs[4] = { url: "about:debugging", windowId: 1 };
  c.tabs[5] = { url: "https://addons.mozilla.org/x", windowId: 1 };
  await c.click(4);  // non-armable page: asks to start a session instead (denied here)
  await c.click(5);
  assert.strictEqual(c.armed().size, 0);
  assert.strictEqual((await c.call("tabs_list", {})).result.session, false);
});

test("second click disarms; Alt+Shift+K disarms all; closing a tab disarms it", async () => {
  const b = load();
  await b.click(1);
  await b.click(1);
  assert.strictEqual(b.armed().size, 0);
  await b.click(1);
  await b.click(3);
  assert.strictEqual(b.armed().size, 2);
  b.on.command("disarm-all");
  assert.strictEqual(b.armed().size, 0);
  await b.click(3);
  b.on.removed(3);
  assert.strictEqual(b.armed().size, 0);
});

test("out-of-scope armed tab: everything but tabs_list is OUT_OF_SCOPE; only Shift+click widens", async () => {
  const b = load({ page: { zbScroll: { ok: true, scrollX: 0, scrollY: 50 } } });
  await b.click(1);
  b.tabs[1].url = "https://github.com/login";
  b.on.updated(1, {}, { ...b.tabs[1], id: 1 });
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[2] === "!!"));
  const list = (await b.call("tabs_list", {})).result.tabs;
  assert.deepStrictEqual(list[0], { tabId: 1, title: "", url: "", active: true, inScope: false });  // no leak
  for (const [tool, args] of [["scroll", { tabId: 1, dy: 5 }], ["screenshot", { tabId: 1 }], ["tab_close", { tabId: 1 }]])
    assert.strictEqual((await b.call(tool, args)).error.code, "OUT_OF_SCOPE", tool);
  assert.deepStrictEqual((await b.call("reload", { urlPattern: "*" })).result.reloaded, []);
  await b.click(1, true);  // Shift+click: widen
  assert.ok(b.armed().get(1).has("https://github.com"));
  const sc = (await b.call("scroll", { tabId: 1, dy: 5 })).result;
  assert.deepStrictEqual([sc.scrollY, sc.target], [50, "page"]);  // a junk target from the page is never passed through
});

test("plain click on an out-of-scope (!!) tab disarms; never silently widens", async () => {
  const b = load();
  await b.click(1);
  b.tabs[1].url = "https://accounts.google.com/";
  await b.click(1);
  assert.strictEqual(b.armed().size, 0);
});

test("host permissions are released at startup and when nothing is armed", async () => {
  const b = load();
  await new Promise((r) => setImmediate(r));
  assert.ok(b.calls.some((c) => c[0] === "permissions.remove"));  // startup
  const n = b.calls.length;
  await b.click(1);
  await b.click(3);
  await b.click(1);
  await new Promise((r) => setImmediate(r));
  assert.ok(!b.calls.slice(n).some((c) => c[0] === "permissions.remove"), "tab 3 still armed");
  b.on.removed(3);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(b.calls.slice(n).filter((c) => c[0] === "permissions.remove"), [["permissions.remove", ["<all_urls>"]]]);
});

test("screenshot refused when cross-origin frames are visible", async () => {
  const b = load({ page: { zbPageMetrics: { ok: true, foreignFrames: 1, scrollX: 0, scrollY: 0, vw: 1, vh: 1, dw: 1, dh: 1 } } });
  await b.click(1);
  assert.strictEqual((await b.call("screenshot", { tabId: 1 })).error.code, "REFUSED");
  assert.ok(!b.calls.some((c) => c[0] === "capture"));
});

test("lost host permission (URL unreadable) => OUT_OF_SCOPE", async () => {
  const b = load();
  await b.click(1);
  delete b.tabs[1].url;
  assert.strictEqual((await b.call("click", { tabId: 1, selector: "a" })).error.code, "OUT_OF_SCOPE");
});

test("navigate stays in scope; tab_open is restricted to approved sites", async () => {
  const b = load();
  await b.click(1);
  assert.strictEqual((await b.call("navigate", { tabId: 1, url: "https://evil.example/?q=secret" })).error.code, "OUT_OF_SCOPE");
  assert.ok((await b.call("navigate", { tabId: 1, url: "http://127.0.0.1:8000/" })).ok);
  assert.strictEqual((await b.call("tab_open", { url: "https://evil.example/" })).error.code, "OUT_OF_SCOPE");
  assert.ok(!b.calls.some((c) => c[0] === "create"));
});

test("tab_open auto-arms tabs on approved sites (localhost, or a site the user armed)", async () => {
  const b = load({ page: { zbScroll: { ok: true, scrollX: 0, scrollY: 1 } } });
  await b.click(3);  // user arms github.com
  const r = await b.call("tab_open", { url: "https://github.com/settings" });
  assert.deepStrictEqual([r.result.armed, r.result.tabId], [true, 50]);
  assert.deepStrictEqual(plain(b.armed().get(50)), ["https://github.com"]);  // ZB-2: no localhost in a public tab's scope
  assert.ok((await b.call("scroll", { tabId: 50, dy: 1 })).ok);  // usable immediately
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[1] === 50 && c[2] === "ON"));
  assert.strictEqual((await b.call("navigate", { tabId: 50, url: "http://localhost:8888/" })).error.code, "OUT_OF_SCOPE");
  assert.strictEqual((await b.call("tab_open", { url: "http://localhost:5173/" })).error.code, "OUT_OF_SCOPE");
  await b.click(1);  // the user arms a localhost tab: local addresses are now in scope for it and openable
  assert.deepStrictEqual(plain(b.armed().get(1)), ["http://localhost:3000", "http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
  const local = await b.call("tab_open", { url: "http://localhost:5173/" });
  assert.strictEqual(local.result.armed, true);
});

test("public tab: Shift+click still widens it to a local address by hand (ZB-2)", async () => {
  const b = load();
  await b.click(3);
  b.tabs[3].url = "http://localhost:3000/app";
  assert.strictEqual((await b.call("read_page", { tabId: 3 })).error.code, "OUT_OF_SCOPE");
  await b.click(3, true);
  assert.deepStrictEqual(plain(b.armed().get(3)), ["https://github.com", "http://localhost:3000"]);
});

test("tab_open without any granted permission opens an UNARMED tab", async () => {
  const b = load({ hasPermission: false });
  await b.click(1);  // arming makes localhost openable; the grant is then missing (e.g. revoked in about:addons)
  const r = await b.call("tab_open", { url: "http://localhost:5173/" });
  assert.deepStrictEqual([r.result.armed, r.result.tabId], [false, 50]);
  assert.strictEqual((await b.call("click", { tabId: 50, selector: "a" })).error.code, "NOT_ARMED");
});

test("page actions inject only into frame 0 with fixed functions, origin-pinned", async () => {
  const b = load({ page: { zbClick: { ok: true, tag: "button", text: "x".repeat(500) } } });  // sanitized to schema size
  await b.click(1);
  const r = await b.call("click", { tabId: 1, selector: "#go" });
  assert.strictEqual(r.result.text.length, 200);
  assert.strictEqual(r.tabUrl, "http://localhost:3000/app");
  assert.deepStrictEqual(b.calls.filter((c) => c[0] === "exec").map((c) => c.slice(0, 4)), [["exec", 1, "zbShow", [0]], ["exec", 1, "zbClick", [0]]]);
});

test("hostile page results are rejected or sanitized", async () => {
  const b = load({ page: { zbClick: { ok: false, code: "PWNED", message: "<script>" }, zbScroll: "not an object" } });
  await b.click(1);
  assert.strictEqual((await b.call("click", { tabId: 1, selector: "a" })).error.code, "INTERNAL");
  assert.strictEqual((await b.call("scroll", { tabId: 1, dy: 1 })).error.code, "INTERNAL");
});

test("type: background pre-check refuses sensitive fields before typing", async () => {
  const b = load({ page: { zbFieldInfo: { ok: true, found: true, tag: "INPUT", type: "password", autocomplete: "" },
                            zbType: { ok: true, tag: "input", typed: 3, method: "insertText" } } });
  await b.click(1);
  assert.strictEqual((await b.call("type", { tabId: 1, text: "pw!", selector: "#p" })).error.code, "REFUSED");
  assert.ok(!b.calls.some((c) => c[2] === "zbType"));
});

test("screenshot: scale 1, viewport PNG, fullPage JPEG capped at 1280x8000", async () => {
  const metrics = { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 100, vw: 1000, vh: 700, dw: 1500, dh: 20000 };
  const b = load({ page: { zbPageMetrics: metrics } });
  await b.click(1);
  const v = (await b.call("screenshot", { tabId: 1 })).result;
  assert.deepStrictEqual([v.mimeType, v.width, v.height, v.truncated], ["image/png", 1000, 700, false]);
  const f = (await b.call("screenshot", { tabId: 1, fullPage: true })).result;
  assert.deepStrictEqual([f.mimeType, f.width, f.height, f.truncated], ["image/jpeg", 1280, 8000, true]);
  const caps = b.calls.filter((c) => c[0] === "capture").map((c) => c[2]);
  assert.deepStrictEqual(caps[0], { format: "png", scale: 1 });
  assert.deepStrictEqual(caps[1], { format: "jpeg", quality: 80, scale: 1, rect: { x: 0, y: 0, width: 1280, height: 8000 } });
});

test("invalid requests never reach browser APIs", async () => {
  const b = load();
  await b.click(1);
  const n = b.calls.length;
  for (const m of [null, { v: 1, id: "x", tool: "click", args: {} }, { v: 1, id: "a".repeat(32), tool: "eval", args: {} },
                   { v: 1, id: "a".repeat(32), tool: "click", args: { tabId: 1, selector: "a", x: 1, y: 1 } }]) {
    assert.strictEqual((await b.ctx.handleRequest(m)).error.code, "INVALID");
  }
  assert.strictEqual(b.calls.length, n);
});

test("host messages are answered on the port", async () => {
  const b = load();
  await b.on.message({ v: 1, id: "f".repeat(32), tool: "tabs_list", args: {} });
  assert.deepStrictEqual(plain(b.port.posted[0]), { v: 1, id: "f".repeat(32), ok: true, result: { tabs: [], session: false } });
});

test("go-anywhere: clicked tab gets scope *, can navigate and open tabs on any site", async () => {
  const b = load({ goAnywhere: true, page: { zbScroll: { ok: true, scrollX: 0, scrollY: 1 } } });
  await b.click(1);
  assert.deepStrictEqual(plain(b.armed().get(1)), ["*"]);
  assert.ok((await b.call("navigate", { tabId: 1, url: "https://news.example/today" })).ok);
  b.on.updated(1, {}, { ...b.tabs[1], id: 1 });
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[1] === 1 && c[2] === "ON"));
  const r = await b.call("tab_open", { url: "https://www.wikipedia.org/" });
  assert.deepStrictEqual([r.result.armed, r.result.tabId], [true, 50]);
  assert.ok((await b.call("scroll", { tabId: 50, dy: 1 })).ok);
  assert.strictEqual((await b.call("tab_open", { url: "https://addons.mozilla.org/x" })).error.code, "OUT_OF_SCOPE");
});

test("go-anywhere: user's other tabs stay invisible and untouchable", async () => {
  const b = load({ goAnywhere: true });
  await b.click(1);
  assert.deepStrictEqual((await b.call("tabs_list", {})).result.tabs.map((t) => t.tabId), [1]);
  assert.strictEqual((await b.call("read_page", { tabId: 2 })).error.code, "NOT_ARMED");
  assert.strictEqual((await b.call("screenshot", { tabId: 2 })).error.code, "NOT_ARMED");
});

test("go-anywhere: with nothing armed (no permission), opened tabs stay unarmed", async () => {
  const b = load({ goAnywhere: true, hasPermission: false });
  const r = await b.call("tab_open", { url: "https://www.wikipedia.org/" });
  assert.strictEqual(r.result.armed, false);
});

test("go-anywhere: screenshots allowed despite third-party frames", async () => {
  const b = load({ goAnywhere: true, page: { zbPageMetrics: { ok: true, foreignFrames: 3, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 } } });
  await b.click(1);
  assert.ok((await b.call("screenshot", { tabId: 1 })).ok);
});

test("read_page: returns sanitized text and http(s) links only", async () => {
  const b = load({ page: { zbReadText: { ok: true, title: "T".repeat(300), text: "hello", truncated: false,
    links: [{ text: "ok", href: "https://a.example/" }, { text: "js", href: "javascript:alert(1)" }, { text: 5, href: "x" }, null] } } });
  await b.click(1);
  const r = await b.call("read_page", { tabId: 1 });
  assert.strictEqual(r.result.title.length, 200);
  assert.strictEqual(r.result.url, "http://localhost:3000/app");
  assert.deepStrictEqual(r.result.links, [{ text: "ok", href: "https://a.example/" }]);
  assert.strictEqual((await b.call("read_page", { tabId: 1, maxChars: 10 })).error.code, "INVALID");
});

test("session from a new-tab page: no tab armed, Claude can open its own armed tabs; Alt+Shift+K ends it", async () => {
  const b = load({ goAnywhere: true });
  b.tabs[9] = { url: "about:newtab", windowId: 1 };
  await b.click(9);
  assert.ok(b.calls.some((c) => c[0] === "update" && c[1] === 9 && c[2].url === "moz-extension://zb/pages/start.html"));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false, "not on until the start page grants");
  b.on.permAdded({ origins: ["<all_urls>"], permissions: [] });
  assert.strictEqual(b.armed().size, 0);
  assert.deepStrictEqual((await b.call("tabs_list", {})).result, { tabs: [], session: true });
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[1] === undefined && c[2] === "AI"));
  const r = await b.call("tab_open", { url: "https://www.wikipedia.org/" });
  assert.strictEqual(r.result.armed, true);
  const n = b.calls.length;
  b.on.command("disarm-all");
  await new Promise((r2) => setImmediate(r2));
  assert.deepStrictEqual((await b.call("tabs_list", {})).result, { tabs: [], session: false });
  assert.ok(b.calls.slice(n).some((c) => c[0] === "permissions.remove"));
});

test("Alt+Shift+C opens the start page; clicking on a new tab again ends the session", async () => {
  const b = load({ goAnywhere: true });
  b.on.command("start-session");
  await new Promise((r) => setImmediate(r));
  assert.ok(b.calls.some((c) => c[0] === "create" && c[1] === "moz-extension://zb/pages/start.html"));
  b.on.permAdded({ origins: ["<all_urls>"] });
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
  b.tabs[9] = { url: "about:home", windowId: 1 };
  await b.click(9);
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
});

test("always-on: a granted session resumes at startup and a new-tab click never turns it off", async () => {
  const b = load({ goAnywhere: true, alwaysOn: true });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
  assert.ok(!b.calls.some((c) => c[0] === "permissions.remove"), "grant kept");
  assert.ok(!b.calls.some((c) => c[0] === "permissions.request"), "no prompt without a click");
  b.tabs[9] = { url: "about:home", windowId: 1 };
  await b.click(9);
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
  assert.strictEqual((await b.call("tab_open", { url: "https://www.wikipedia.org/" })).result.armed, true);
  const n = b.calls.length;
  b.on.command("disarm-all");
  await new Promise((r) => setImmediate(r));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
  assert.ok(b.calls.slice(n).some((c) => c[0] === "permissions.remove"), "kill switch revokes the grant");
});

test("sessions expire: never resumed past the limit or without a start time, and end mid-use (ZB-3)", async () => {
  for (const sessionStartedAt of [Date.now() - 9 * 3600000, 0, Date.now() + 3600000]) {
    const b = load({ goAnywhere: true, alwaysOn: true, sessionStartedAt });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual((await b.call("tabs_list", {})).result.session, false, String(sessionStartedAt));
    assert.ok(b.calls.some((c) => c[0] === "permissions.remove"), "grant released");
  }
  const b = load({ goAnywhere: true, alwaysOn: true, sessionStartedAt: Date.now() - 8 * 3600000 + 80 });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
  await b.click(1);
  await new Promise((r) => setTimeout(r, 120));
  const r = await b.call("tabs_list", {});
  assert.deepStrictEqual([r.result.session, r.result.tabs.length], [false, 0]);
  assert.strictEqual(b.kept.sessionStartedAt, undefined);
});

test("turning Claude on records when, so a restart doesn't extend the session", async () => {
  const b = load({ alwaysOn: true, hasPermission: false, sessionStartedAt: 0 });
  await new Promise((r) => setImmediate(r));
  b.on.permAdded({ origins: ["<all_urls>"] });
  assert.ok(Math.abs(b.kept.sessionStartedAt - Date.now()) < 1000);
});

test("always-on is off by default", () => {
  assert.strictEqual(require(path.join(EXT, "config.js")).ZB_DEFAULTS.alwaysOn, false);
});

test("always-on: without a prior grant, Claude stays off until you click", async () => {
  const b = load({ goAnywhere: true, alwaysOn: true, hasPermission: false });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
  b.tabs[9] = { url: "about:newtab", windowId: 1 };
  await b.click(9);
  assert.ok(b.calls.some((c) => c[0] === "update" && c[2].url.endsWith("pages/start.html")));
  b.on.permAdded({ origins: ["<all_urls>"] });
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
  b.on.permRemoved({ origins: ["<all_urls>"] });  // e.g. switched off in the add-ons manager
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
});

test("navigate refuses the add-on store even in go-anywhere mode", async () => {
  const b = load({ goAnywhere: true });
  await b.click(1);
  assert.strictEqual((await b.call("navigate", { tabId: 1, url: "https://addons.mozilla.org/en-US/firefox/" })).error.code, "OUT_OF_SCOPE");
  assert.ok(!b.calls.some((c) => c[0] === "update" && c[2].url && c[2].url.includes("addons.mozilla.org")));
});

test("without always-on, arming a tab does not start a session; the start page does", async () => {
  const b = load({ goAnywhere: true, alwaysOn: false });
  await b.click(1);
  b.on.permAdded({ origins: ["<all_urls>"] });
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
  b.tabs[9] = { url: "about:newtab", windowId: 1 };
  await b.click(9);
  b.on.permAdded({ origins: ["<all_urls>"] });
  assert.strictEqual((await b.call("tabs_list", {})).result.session, true);
});

test("inject_css: adds CSS to the top frame, refuses anything that loads resources, clears", async () => {
  const b = load({ goAnywhere: true });
  assert.strictEqual((await b.call("inject_css", { tabId: 1, css: "body{color:red}" })).error.code, "NOT_ARMED");
  await b.click(1);
  const r = await b.call("inject_css", { tabId: 1, css: "body{color:red}" });
  assert.deepStrictEqual(r.result, { tabId: 1, active: 1 });
  assert.ok(b.calls.some((c) => c[0] === "insertCSS" && c[1] === 1 && c[2][0] === 0 && c[3] === "body{color:red}"));
  for (const css of ["a{background:url(https://evil.example/x)}", "@import 'x.css';", "p{background:u\\72l(x)}",
                     "div{background-image:image-set('a.png' 1x)}", "div{background:-moz-element(#x)}"]) {
    const bad = await b.call("inject_css", { tabId: 1, css });
    assert.strictEqual(bad.error.code, "REFUSED", css);
  }
  assert.strictEqual(b.calls.filter((c) => c[0] === "insertCSS").length, 1);
  assert.strictEqual((await b.call("inject_css", { tabId: 1, css: "p{margin:0}" })).result.active, 2);
  const cleared = await b.call("inject_css", { tabId: 1, clear: true });
  assert.deepStrictEqual(cleared.result, { tabId: 1, active: 0 });
  assert.deepStrictEqual(b.calls.filter((c) => c[0] === "removeCSS").map((c) => c[2]), ["body{color:red}", "p{margin:0}"]);
  for (const args of [{ tabId: 1 }, { tabId: 1, css: "a{}", clear: true }, { tabId: 1, clear: false }, { tabId: 1, css: "" }]) {
    assert.strictEqual((await b.call("inject_css", args)).error.code, "INVALID", JSON.stringify(args));
  }
});

test("inject_css: navigation forgets added CSS; at most 20 sheets; disarm removes them", async () => {
  const b = load({ goAnywhere: true });
  await b.click(1);
  await b.call("inject_css", { tabId: 1, css: "a{}" });
  b.on.updated(1, { status: "loading" }, { ...b.tabs[1], id: 1 });
  assert.strictEqual((await b.call("inject_css", { tabId: 1, css: "b{}" })).result.active, 1);
  for (let i = 0; i < 19; i++) await b.call("inject_css", { tabId: 1, css: `i${i}{}` });
  assert.strictEqual((await b.call("inject_css", { tabId: 1, css: "x{}" })).error.code, "REFUSED");
  const n = b.calls.length;
  await b.click(1);  // disarm
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(b.calls.slice(n).filter((c) => c[0] === "removeCSS").length, 20);
});

test("settings from storage apply (sanitized) and change live", async () => {
  const b = load({ stored: { goAnywhere: true, showActivity: false, hostName: "evil" } });
  await b.call("tabs_list", {});
  assert.strictEqual(vm.runInContext("ZB_CONFIG.goAnywhere", b.ctx), true);
  assert.strictEqual(vm.runInContext("ZB_CONFIG.hostName", b.ctx), "zenbridge");
  await b.click(1);
  await b.call("scroll", { tabId: 1, dy: 1 });
  assert.ok(!b.calls.some((c) => c[0] === "exec" && c[2] === "zbShow"), "showActivity off: no overlay");
  b.on.storage({ settings: { newValue: { goAnywhere: false } } }, "local");
  assert.strictEqual(vm.runInContext("ZB_CONFIG.goAnywhere", b.ctx), false);
  b.on.storage({ settings: { newValue: { goAnywhere: true } } }, "sync");  // other areas ignored
  assert.strictEqual(vm.runInContext("ZB_CONFIG.goAnywhere", b.ctx), false);
});

test("companion app missing: '!' badge and status; recovers when it connects", async () => {
  const b = load();
  assert.strictEqual(vm.runInContext("zbStatus().host", b.ctx), "connecting");
  b.on.disconnect({ error: { message: "No such native application zenbridge" } });
  assert.strictEqual(vm.runInContext("zbStatus().host", b.ctx), "missing");
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[1] === undefined && c[2] === "!"));
  b.on.disconnect({ error: { message: "host exited" } });
  assert.strictEqual(vm.runInContext("zbStatus().host", b.ctx), "disconnected");
});

test("a frozen page or a tab that won't render fails fast with TIMEOUT instead of hanging", async () => {
  const b = load({ hang: ["zbClick", "zbShow"] });
  await b.click(1);
  const t0 = Date.now();
  const r = await b.call("click", { tabId: 1, selector: "a" });
  assert.strictEqual(r.error.code, "TIMEOUT");
  assert.match(r.error.message, /may still happen/);
  assert.ok(Date.now() - t0 < 2000);
  const c = load({ hang: ["capture"], page: { zbPageMetrics: { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 } } });
  await c.click(1);
  const s = await c.call("screenshot", { tabId: 1 });
  assert.strictEqual(s.error.code, "TIMEOUT");
  assert.match(s.error.message, /tab_switch/);
  assert.ok(c.calls.filter((x) => x[2] === "zbShow").length === 2, "overlay restored after a failed capture");
});

test("controlled tabs go into a purple 'Claude' tab group and leave it on disarm", async () => {
  const b = load();
  await b.click(1);
  await new Promise((r) => setImmediate(r));
  assert.ok(b.calls.some((c) => c[0] === "group"));
  assert.ok(b.calls.some((c) => c[0] === "tabGroups.update" && c[2].title === "Claude" && c[2].color === "purple"));
  b.tabs[1].groupId = 7;
  await b.click(1);
  await new Promise((r) => setImmediate(r));
  assert.ok(b.calls.some((c) => c[0] === "ungroup" && c[1] === 1));
});

test("activity cue: cursor before clicks, overlay hidden during screenshot capture", async () => {
  const b = load({ page: { zbPageMetrics: { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 } } });
  await b.click(1);
  const n = b.calls.length;
  await b.call("screenshot", { tabId: 1 });
  const seq = b.calls.slice(n).filter((c) => c[0] === "exec" || c[0] === "capture").map((c) => (c[0] === "capture" ? "capture" : c[2]));
  assert.deepStrictEqual(seq, ["zbPageMetrics", "zbShow", "capture", "zbShow"]);
});

test("a page that hides or covers the activity overlay gets no actions (R-017)", async () => {
  for (const zbShow of [{ ok: true, visible: false }, { ok: true }, { ok: false, code: "INTERNAL" }]) {
    const b = load({ page: { zbShow, zbScroll: { ok: true, scrollX: 0, scrollY: 9 }, zbReadText: { ok: true, title: "", text: "", links: [] } } });
    await b.click(1);
    const r = await b.call("scroll", { tabId: 1, dy: 9 });
    assert.ok(["REFUSED", "INTERNAL"].includes(r.error.code), JSON.stringify(r));
    assert.strictEqual((await b.call("read_page", { tabId: 1 })).ok, false);
    assert.ok(!b.calls.some((c) => c[0] === "exec" && ["zbScroll", "zbReadText"].includes(c[2])), "the action never ran");
  }
  const hidden = load({ page: { zbShow: { ok: true, visible: false }, zbScroll: { ok: true, scrollX: 0, scrollY: 9 } } });
  await hidden.click(1);
  assert.match((await hidden.call("scroll", { tabId: 1, dy: 9 })).error.message, /hides or covers/);
  // With activity cues switched off in settings there is no overlay to check.
  const off = load({ stored: { showActivity: false }, page: { zbShow: { ok: true, visible: false }, zbScroll: { ok: true, scrollX: 0, scrollY: 9 } } });
  await off.click(1);
  assert.strictEqual((await off.call("scroll", { tabId: 1, dy: 9 })).result.scrollY, 9);
  // Hiding the overlay for a screenshot, and re-showing it after, never fail the capture.
  const shot = load({ page: { zbShow: { ok: false, code: "INTERNAL" },
    zbPageMetrics: { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 } } });
  await shot.click(1);
  assert.ok((await shot.call("screenshot", { tabId: 1 })).ok);
});

// ------------------------------------------------------------ Chrome-parity tools
const pageOps = (byOp) => ({ zbPage: (a) => (byOp[a.op] !== undefined ? (typeof byOp[a.op] === "function" ? byOp[a.op](a) : byOp[a.op]) : { ok: true }) });
const execs = (b, name = "zbPage") => b.calls.filter((c) => c[0] === "exec" && c[2] === name).map((c) => c[4]);

test("read_tree and find: page results are size-checked; bad refs dropped; glow cue only", async () => {
  const b = load({ page: pageOps({
    tree: { ok: true, title: "T".repeat(500), tree: "- button \"Go\" [ref_1]", truncated: false, nodes: 3 },
    find: { ok: true, more: true, matches: [{ ref: "ref_1", role: "button", name: "x".repeat(900), x: 1e12, y: 5, inView: 1 },
      { ref: "javascript:1", role: "link", name: "bad", x: 0, y: 0, inView: true }] } }) });
  await b.click(1);
  const t = await b.call("read_tree", { tabId: 1, filter: "interactive" });
  assert.strictEqual(t.result.title.length, 200);
  assert.deepStrictEqual(execs(b).at(-1), { op: "tree", filter: "interactive", depth: 30, maxChars: 50000 });
  const f = await b.call("find", { tabId: 1, query: "go button" });
  assert.deepStrictEqual(f.result.matches.map((m) => m.ref), ["ref_1"]);
  assert.strictEqual(f.result.matches[0].name.length, 200);
  assert.strictEqual(f.result.matches[0].x, 1000000);
  assert.deepStrictEqual(execs(b, "zbShow").at(-1), { kind: "glow" });
});

test("hover, key, form_input, drag: fixed page ops with a cursor on the target", async () => {
  const b = load({ page: pageOps({ hover: { ok: true, tag: "a", text: "Menu" }, key: { ok: true, tag: "input", pressed: 2 },
    form: { ok: true, tag: "select", kind: "evil", applied: true }, drag: { ok: true, tag: "div", text: "", html5: true } }) });
  await b.click(1);
  assert.deepStrictEqual((await b.call("hover", { tabId: 1, ref: "ref_4" })).result, { tag: "a", text: "Menu" });
  assert.deepStrictEqual(execs(b, "zbShow").at(-1), { kind: "hover", ref: "ref_4" });
  assert.strictEqual((await b.call("key", { tabId: 1, keys: "cmd+a Backspace" })).result.pressed, 2);
  assert.deepStrictEqual(execs(b).at(-1), { op: "key", keys: "cmd+a Backspace" });
  assert.strictEqual((await b.call("form_input", { tabId: 1, ref: "ref_2", value: "CA" })).result.kind, "text");  // unknown kind sanitized
  const d = await b.call("drag", { tabId: 1, from: { ref: "ref_1" }, to: { x: 5, y: 6 } });
  assert.strictEqual(d.result.html5, true);
  const shows = execs(b, "zbShow");
  assert.deepStrictEqual(shows.slice(-2), [{ kind: "hover", ref: "ref_1" }, { kind: "hover", x: 5, y: 6 }]);
});

test("new tools refuse unarmed tabs and out-of-scope pages like the rest", async () => {
  const b = load({ page: pageOps({}) });
  for (const [tool, args] of [["read_tree", {}], ["find", { query: "x" }], ["key", { keys: "a" }], ["network_requests", {}],
    ["console_messages", {}], ["resize_window", { width: 800, height: 600 }], ["wait_for", { seconds: 0 }]]) {
    assert.strictEqual((await b.call(tool, { tabId: 2, ...args })).error.code, "NOT_ARMED", tool);
  }
  assert.ok(!b.calls.some((c) => c[0] === "exec" || c[0] === "windows.update"));
});

test("navigate history, screenshot region, resize_window", async () => {
  const metrics = { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 100, vw: 1000, vh: 700, dw: 1000, dh: 5000 };
  const b = load({ page: { zbPageMetrics: metrics } });
  await b.click(1);
  b.tabs[1].backTo = "http://localhost:3000/prev";
  assert.strictEqual((await b.call("navigate", { tabId: 1, history: "back" })).result.url, "http://localhost:3000/prev");
  assert.ok(b.calls.some((c) => c[0] === "goBack" && c[1] === 1));
  b.tabs[1].forwardTo = "https://bank.example/accounts?acct=123";  // history may leave scope: never report that URL
  assert.strictEqual((await b.call("navigate", { tabId: 1, history: "forward" })).result.url, "(a page outside this tab's scope)");
  b.tabs[1].url = "http://localhost:3000/app";
  const r = await b.call("screenshot", { tabId: 1, region: { x: 900, y: 10, width: 300, height: 50 } });
  assert.deepStrictEqual(b.calls.find((c) => c[0] === "capture")[2], { format: "png", scale: 2, rect: { x: 900, y: 110, width: 100, height: 50 } });
  assert.deepStrictEqual([r.result.width, r.result.height, r.result.scale], [200, 100, 2]);
  assert.strictEqual((await b.call("screenshot", { tabId: 1, region: { x: 1000, y: 0, width: 5, height: 5 } })).error.code, "INVALID");
  const w = await b.call("resize_window", { tabId: 1, width: 800, height: 600 });
  assert.deepStrictEqual(w.result, { width: 800, height: 600 });
  assert.deepStrictEqual(b.calls.filter((c) => c[0] === "windows.update").map((c) => c[2]), [{ state: "normal" }, { width: 800, height: 600 }]);
});

test("network_requests: armed tabs only, credentials redacted, nothing from out-of-scope pages, fresh log per site", async () => {
  const b = load();
  await b.click(1);
  const req = (tabId, url, extra = {}) => b.on.completed({ tabId, url, method: "GET", type: "xmlhttprequest", statusCode: 200,
    timeStamp: 5, documentUrl: "http://localhost:3000/app", ...extra });
  b.on.beforeRequest({ tabId: 1, url: "http://localhost:3000/app", type: "main_frame" });
  req(1, "http://localhost:3000/api?token=abc&q=1");
  req(2, "https://bank.example/api/balance", { documentUrl: "https://bank.example/" });  // unarmed tab
  req(1, "https://evil.example/x", { documentUrl: "https://evil.example/" });            // from an out-of-scope page
  b.on.netError({ tabId: 1, url: "http://localhost:3000/down", method: "POST", type: "fetch", timeStamp: 6,
    documentUrl: "http://localhost:3000/app", error: "NS_ERROR_CONNECTION_REFUSED" });
  let r = await b.call("network_requests", { tabId: 1 });
  assert.deepStrictEqual(r.result.requests.map((x) => x.url), ["http://localhost:3000/api?token=REDACTED&q=1", "http://localhost:3000/down"]);
  assert.strictEqual(r.result.requests[1].error, "NS_ERROR_CONNECTION_REFUSED");
  assert.ok(!JSON.stringify(r).includes("bank.example"));
  r = await b.call("network_requests", { tabId: 1, urlPattern: "/down" });
  assert.strictEqual(r.result.requests.length, 1);
  b.on.beforeRequest({ tabId: 1, url: "http://127.0.0.1:8080/", type: "main_frame" });  // new site: log starts over
  assert.deepStrictEqual((await b.call("network_requests", { tabId: 1 })).result.requests, []);
  req(1, "http://127.0.0.1:8080/a", { documentUrl: "http://127.0.0.1:8080/" });
  await b.call("network_requests", { tabId: 1, clear: true });
  assert.deepStrictEqual((await b.call("network_requests", { tabId: 1 })).result.requests, []);
});

test("console_messages: capture starts on first call and is re-hooked after each page load", async () => {
  const b = load({ page: pageOps({ consoleRead: (a) => ({ ok: true, capturing: true,
    messages: [{ level: "error", text: "boom", time: 1 }, { level: "pwned", text: "x", time: 1 }] }), consoleHook: { ok: true, capturing: true } }) });
  await b.click(1);
  b.on.updated(1, { status: "complete" }, b.tabs[1]);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(execs(b).filter((a) => a.op === "consoleHook").length, 0);  // not before Claude asks
  const r = await b.call("console_messages", { tabId: 1, onlyErrors: true });
  assert.deepStrictEqual(r.result.messages, [{ level: "error", text: "boom", time: 1 }]);
  assert.deepStrictEqual(execs(b).at(-1), { op: "consoleRead", filter: "", onlyErrors: true, clear: false, limit: 100 });
  b.on.updated(1, { status: "complete" }, b.tabs[1]);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(execs(b).filter((a) => a.op === "consoleHook").length, 1);
});

test("file_upload: pieces are reassembled for the page; incomplete, oversized or Claude-off uploads are refused", async () => {
  const b = load({ page: pageOps({ upload: (a) => ({ ok: true, files: a.files.length, bytes: 3, target: "input" }) }) });
  const id = "a".repeat(32), chunk = (index, data, extra = {}) => b.call("upload_chunk",
    { uploadId: id, index, total: 2, name: "a.txt", folder: "~/Downloads", mimeType: "text/plain", modified: 1764900000, detected: "text", data, ...extra });
  assert.strictEqual((await chunk(0, "QUJD")).error.code, "NOT_ARMED");  // nothing armed, no session
  await b.click(1);
  assert.strictEqual((await chunk(0, "QUJD")).result.received, 1);
  assert.strictEqual((await b.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [id] })).error.code, "INVALID");  // incomplete
  assert.strictEqual((await chunk(1, "REVG")).result.received, 2);
  const r = await b.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [id] });
  assert.deepStrictEqual(r.result, { files: 1, bytes: 3, target: "input", origin: "http://localhost:3000" });
  assert.deepStrictEqual(b.asked.at(-1), { kind: "upload", origin: "http://localhost:3000", files: [{ name: "a.txt", folder: "~/Downloads", bytes: 6, modified: 1764900000, detected: "text" }] });
  assert.deepStrictEqual(execs(b).at(-1), { op: "upload", ref: "ref_1", files: [{ name: "a.txt", mimeType: "text/plain", data: "QUJDREVG" }] });
  assert.strictEqual((await b.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [id] })).error.code, "INVALID");  // used up
  assert.strictEqual((await chunk(0, "QUJD", { name: "b.txt" })).result.received, 1);
  assert.strictEqual((await chunk(1, "QUJD", { name: "c.txt" })).error.code, "INVALID");  // inconsistent pieces
  const big = "A".repeat(600000);
  const codes = [];
  for (let i = 0; i < 30; i++) {
    const r = await b.call("upload_chunk", { uploadId: "b".repeat(32), index: i, total: 40, name: "x", folder: "~/Downloads", mimeType: "a/b", modified: 1764900000, detected: "text", data: big });
    codes.push(r.ok ? "ok" : r.error.code);
  }
  assert.strictEqual(codes.indexOf("REFUSED"), 25);  // 25 pieces of 600k fill the 15M-character hold exactly
});

test("wait_for: polls in the page with a timeout above its own", async () => {
  const b = load({ page: pageOps({ wait: { ok: true, met: true, waited: 1.2 } }) });
  await b.click(1);
  assert.deepStrictEqual((await b.call("wait_for", { tabId: 1, text: "Saved" })).result, { met: true, waited: 1.2 });
  assert.deepStrictEqual(execs(b).at(-1), { op: "wait", text: "Saved", gone: false, seconds: 3 });
  assert.deepStrictEqual((await b.call("wait_for", { tabId: 1, seconds: 0 })).result, { met: true, waited: 0 });
});

// ------------------------------------------------------------ ZB-7: you allow every upload
async function readyUpload(b, name = "id_card.png") {
  const id = "c".repeat(32);
  await b.call("upload_chunk", { uploadId: id, index: 0, total: 1, name, folder: "~/Downloads", mimeType: "image/png", modified: 1764900000, detected: "PNG image", data: "QUJDRA==" });
  return id;
}
const uploadPage = () => pageOps({ upload: (a) => ({ ok: true, files: a.files.length, bytes: 4, target: "input" }) });

test("file_upload waits for your Allow in a zenbridge window; Don't allow or no answer refuses it (ZB-7)", async () => {
  const yes = load({ page: uploadPage() });
  await yes.click(1);
  const r = await yes.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [await readyUpload(yes)] });
  assert.strictEqual(r.result.origin, "http://localhost:3000");
  assert.deepStrictEqual(yes.asked, [{ kind: "upload", origin: "http://localhost:3000", files: [{ name: "id_card.png", folder: "~/Downloads", bytes: 4, modified: 1764900000, detected: "PNG image" }] }]);
  const ask = yes.calls.findIndex((c) => c[0] === "confirm");
  const put = yes.calls.findIndex((c) => c[0] === "exec" && c[2] === "zbPage" && c[4].op === "upload");
  assert.ok(ask >= 0 && ask < put, "asked before the file reached the page");
  assert.ok(yes.calls.some((c) => c[0] === "windows.remove"), "the window closes once answered");

  const no = load({ page: uploadPage(), confirm: "deny" });
  await no.click(1);
  const d = await no.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [await readyUpload(no)] });
  assert.strictEqual(d.error.code, "REFUSED");
  assert.match(d.error.message, /did not allow this upload/);
  assert.ok(!execs(no).some((a) => a.op === "upload"), "nothing reached the page");
  assert.strictEqual((await no.call("file_upload", { tabId: 1, ref: "ref_1", uploads: ["c".repeat(32)] })).error.code, "INVALID",
    "a refused upload is gone; it can't be retried without asking again");

  // No answer: the window stays up; Alt+Shift+K (or the 60 s timeout, or closing it) answers no.
  const quiet = load({ page: uploadPage(), confirm: "ignore" });
  await quiet.click(1);
  const pending = quiet.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [await readyUpload(quiet)] });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(quiet.asked.length, 1);
  quiet.on.windowRemoved(901);  // you close the window
  assert.strictEqual((await pending).error.code, "REFUSED");
  assert.ok(!execs(quiet).some((a) => a.op === "upload"));
});

test("file_upload: if the tab moves to another site while you decide, nothing is uploaded (ZB-7)", async () => {
  const b = load({ page: uploadPage(), confirm: "ignore" });
  await b.click(1);
  const pending = b.call("file_upload", { tabId: 1, ref: "ref_1", uploads: [await readyUpload(b)] });
  await new Promise((r) => setImmediate(r));
  b.tabs[1].url = "http://localhost:4000/other";  // still in scope, but not the site you were shown
  const qid = vm.runInContext("[...confirms.keys()][0]", b.ctx);
  b.ctx.zbConfirmAnswer(qid, true);
  const r = await pending;
  assert.strictEqual(r.error.code, "REFUSED");
  assert.match(r.error.message, /page changed/);
  assert.ok(!execs(b).some((a) => a.op === "upload"));
});

test("the timeout for questions comes from the schema, and nothing but the confirm page answers them", () => {
  const b = load({ confirm: "ignore" });
  assert.strictEqual(vm.runInContext("ZB_SCHEMA.limits.confirmTimeoutSeconds", b.ctx), 60);
  const src = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
  assert.strictEqual(src.match(/zbConfirmAnswer\(/g).length, 1, "defined once, called by nothing in the background");
  const page = fs.readFileSync(path.join(EXT, "pages", "confirm.js"), "utf8");
  assert.match(page, /if \(pointerClick\(e\) && !\$\("allow"\)\.disabled\) reply\(true\)/, "only a trusted pointer click on an enabled Allow says yes (tests/js/confirm.test.js)");
});

// ------------------------------------------------------------ ZB-8: public <-> local is your call
function sessionOn(b) { b.on.permAdded({ origins: ["<all_urls>"], permissions: [] }); }
async function startSession(b) {
  b.tabs[9] = { url: "about:newtab", windowId: 1 };
  await b.click(9);
  sessionOn(b);
}
const readable = { zbReadText: { ok: true, title: "t", text: "page text", truncated: false, links: [] } };

test("during a session, tab_open to localhost from a public armed tab waits for your Allow (ZB-8)", async () => {
  const b = load({ page: readable, confirm: "ignore" });
  await startSession(b);
  await b.click(3);  // you hand Claude github.com
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);  // it reads the public page (maybe an injection)
  const pending = b.call("tab_open", { url: "http://localhost:8080/admin" });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(b.asked, [{ kind: "site", url: "http://localhost:8080/admin", origin: "http://localhost:8080", local: true,
    newSite: true, crossing: true, longQuery: false, seenPublic: true, seenLocal: false, from: ["https://github.com"], more: 0 }]);
  assert.ok(!b.calls.some((c) => c[0] === "create" && c[1].startsWith("http://localhost")), "not opened while waiting");
  b.ctx.zbConfirmAnswer(vm.runInContext("[...confirms.keys()][0]", b.ctx), false);
  const r = await pending;
  assert.strictEqual(r.error.code, "REFUSED");
  assert.ok(!b.calls.some((c) => c[0] === "create" && c[1].startsWith("http://localhost")));

  const ok = load({ page: readable });
  await startSession(ok);
  await ok.click(3);
  await ok.call("read_page", { tabId: 3 });
  const opened = await ok.call("tab_open", { url: "http://localhost:8080/admin" });
  assert.strictEqual(opened.result.armed, true);
  assert.ok((await ok.call("read_page", { tabId: 50 })).ok, "allowed once: Claude can use it");
  assert.ok((await ok.call("tab_open", { url: "http://localhost:8080/other" })).ok);
  assert.strictEqual(ok.asked.length, 1, "asked once per site per session");
});

test("a local tab you armed yourself needs no question until Claude reads a public site (ZB-8)", async () => {
  const b = load({ page: readable, confirm: ["allow", "deny"] });
  await b.click(1);  // you arm localhost:3000 by hand
  assert.ok((await b.call("read_page", { tabId: 1 })).ok);
  assert.strictEqual(b.asked.length, 0);
  assert.ok((await b.call("tab_open", { url: "http://localhost:5173/" })).ok);
  assert.strictEqual(b.asked.length, 1, "a site Claude hasn't used asks (finding 1), but it is no crossing");
  assert.strictEqual(b.asked[0].crossing, false);
  // Now you also hand it a public page: going there after local work is a crossing.
  await b.click(3);
  const r = await b.call("read_page", { tabId: 3 });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.deepStrictEqual(b.asked.at(-1), { kind: "cross", origin: "https://github.com", local: false, seenPublic: false, seenLocal: true });
  assert.ok(!b.calls.some((c) => c[0] === "exec" && c[1] === 3 && c[2] === "zbReadText"), "the public page was never read");
});

test("after a public page, even your own local tab asks once; denying keeps it untouched (ZB-8)", async () => {
  const b = load({ page: readable, confirm: "deny" });
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);  // public first
  await b.click(1);  // then you arm a local tab
  assert.strictEqual((await b.call("read_page", { tabId: 1 })).error.code, "REFUSED");
  assert.ok(!b.calls.some((c) => c[0] === "exec" && c[1] === 1 && c[2] === "zbReadText"));
  assert.ok((await b.call("read_page", { tabId: 3 })).ok, "the public tab keeps working");
});

test("Claude opening localhost when you never armed a local tab asks, even as the first thing (ZB-8)", async () => {
  const b = load({ page: readable, confirm: "deny" });
  await startSession(b);
  assert.strictEqual((await b.call("tab_open", { url: "http://127.0.0.1:9000/" })).error.code, "REFUSED");
  assert.strictEqual(b.asked[0].local, true);
});

test("go-anywhere: navigating a public tab to a local address, or clicking into one, asks first (ZB-8)", async () => {
  const b = load({ goAnywhere: true, page: { ...readable, zbClick: { ok: true, tag: "a", text: "x" } }, confirm: "deny" });
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  const nav = await b.call("navigate", { tabId: 3, url: "http://localhost:8080/" });
  assert.strictEqual(nav.error.code, "REFUSED");
  assert.ok(!b.calls.some((c) => c[0] === "update" && c[1] === 3), "never navigated");
  b.tabs[3].url = "http://localhost:8080/";  // a link click or redirect got there anyway
  assert.strictEqual((await b.call("read_page", { tabId: 3 })).error.code, "REFUSED");
  assert.strictEqual((await b.call("click", { tabId: 3, selector: "a" })).error.code, "REFUSED");
  assert.ok((await b.call("tab_switch", { tabId: 3 })).ok, "switching or closing a tab reads nothing and never asks");
});

test("Alt+Shift+K forgets what was seen and allowed, and answers open questions with no (ZB-8)", async () => {
  const b = load({ page: readable });
  await startSession(b);
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  await b.call("tab_open", { url: "http://localhost:8080/" });
  assert.strictEqual(b.asked.length, 1);
  b.on.command("disarm-all");
  assert.deepStrictEqual([vm.runInContext("crossing.touched.size", b.ctx), vm.runInContext("crossing.approved.size", b.ctx), vm.runInContext("crossing.handArmedLocal", b.ctx)], [0, 0, false]);
  const q = load({ page: readable, confirm: "ignore" });
  await startSession(q);
  const pending = q.call("tab_open", { url: "http://localhost:8080/" });
  await new Promise((r) => setImmediate(r));
  q.on.command("disarm-all");
  assert.strictEqual((await pending).error.code, "REFUSED");
});

// ------------------------------------------------------------ ZB-9: upgrades get the safe default
test("updating from before 1.5.2 turns a saved alwaysOn off once, keeps only changed settings and says why (ZB-9)", async () => {
  const old = { allowlist: ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"], autoArmOpened: true, alwaysOn: true,
    goAnywhere: true, showActivity: true, cursorDelayMs: 0, tabGroup: true };  // what 1.5.0's save() wrote (the test config's cursor pause is 0)
  const b = load({ stored: old, alwaysOn: false, sessionStartedAt: Date.now() - 60000 });
  await new Promise((r) => setImmediate(r));
  await b.on.installed({ reason: "update", previousVersion: "1.5.0" });
  assert.deepStrictEqual(plain(b.kept.settings), { goAnywhere: true });
  assert.strictEqual(vm.runInContext("ZB_CONFIG.alwaysOn", b.ctx), false);
  assert.ok(b.calls.some((c) => c[0] === "create" && c[1] === "moz-extension://zb/pages/notice.html"));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);

  const from151 = load({ stored: { ...old, alwaysOn: true } });
  await from151.on.installed({ reason: "update", previousVersion: "1.5.1" });
  assert.deepStrictEqual(plain(from151.kept.settings), { goAnywhere: true }, "1.5.1 saved every key too");

  const fine = load({ stored: { ...old, alwaysOn: false } });
  await fine.on.installed({ reason: "update", previousVersion: "1.5.1" });
  assert.ok(!fine.calls.some((c) => c[0] === "create"), "no notice when nothing was turned off");
  for (const ev of [{ reason: "update", previousVersion: "1.5.2" }, { reason: "install" }]) {
    const later = load({ stored: { alwaysOn: true } });
    await later.on.installed(ev);
    assert.strictEqual(later.kept.settings, undefined, JSON.stringify(ev));
  }
});

test("an always-on session from before the update does not resume, even with a fresh start time (ZB-9)", async () => {
  const b = load({ alwaysOn: true, stored: { alwaysOn: true }, sessionStartedAt: Date.now() - 1000 });
  await b.on.installed({ reason: "update", previousVersion: "1.5.1" });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.strictEqual((await b.call("tabs_list", {})).result.session, false);
});

// ---------------------------------------------------------------- ZB-11
test("ZB-11: after the cue, every acting page function is told to check the overlay itself, in its own task", async () => {
  const b = load({ page: { zbClick: { ok: true, tag: "a", text: "" }, zbScroll: { ok: true, scrollX: 0, scrollY: 0, target: "page" },
    zbReadText: { ok: true, title: "", text: "", links: [] }, zbFieldInfo: { ok: true, found: false },
    zbType: { ok: true, tag: "input", typed: 1, method: "insertText" }, zbPage: { ok: true, matches: [], tag: "a", text: "", pressed: 1 },
    zbPageMetrics: { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 } } });
  await b.click(1);
  for (const [tool, args] of [["click", { selector: "a" }], ["scroll", { dy: 10 }], ["read_page", {}], ["type", { text: "x" }],
                              ["find", { query: "x" }], ["key", { keys: "a" }], ["screenshot", {}]]) {
    b.guards.length = 0;
    const r = await b.call(tool, { tabId: 1, ...args });
    assert.ok(r.ok, `${tool}: ${JSON.stringify(r.error)}`);
    for (const [fn, g] of b.guards) {
      if (["zbClick", "zbScroll", "zbReadText", "zbType", "zbPage"].includes(fn)) assert.strictEqual(g, true, `${tool}/${fn}`);
      else assert.strictEqual(g, null, `${tool}/${fn} is not an action`);
    }
  }
});

test("ZB-11: with activity cues off there is no overlay, so nothing is told to check it", async () => {
  const b = load({ stored: { showActivity: false }, page: { zbClick: { ok: true, tag: "a", text: "" } } });
  await b.click(1);
  b.guards.length = 0;
  assert.ok((await b.call("click", { tabId: 1, selector: "a" })).ok);
  assert.deepStrictEqual(b.guards, [["zbClick", null]]);
});

test("ZB-11: an action that finds the overlay covered comes back REFUSED", async () => {
  const b = load({ page: { zbClick: { ok: false, code: "REFUSED", message: "the page covered zenbridge's activity overlay just before the action" } } });
  await b.click(1);
  const r = await b.call("click", { tabId: 1, selector: "a" });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.match(r.error.message, /covered/);
});

test("ZB-11: after waiting for your upload answer, the overlay is cued and checked again before the files go in", async () => {
  const b = load({ page: uploadPage() });
  await b.click(1);
  const id = await readyUpload(b, "a.txt");
  b.calls.length = 0; b.guards.length = 0;
  const r = await b.call("file_upload", { tabId: 1, uploads: [id], selector: "input" });
  assert.ok(r.ok, JSON.stringify(r.error));
  const order = b.calls.filter((c) => c[0] === "confirm" || c[0] === "exec").map((c) => c[0] === "confirm" ? "confirm" : c[2]);
  assert.deepStrictEqual(order, ["confirm", "zbShow", "zbPage"]);
  assert.deepStrictEqual(b.guards.at(-1), ["zbPage", true]);
});

// ---------------------------------------------------------------- ZB-12
test("ZB-12: go-anywhere, from a public page: LAN addresses, mapped loopback and .local names ask first", async () => {
  for (const url of ["http://192.168.1.1/", "http://[::ffff:127.0.0.1]:8080/", "http://10.0.0.5:9000/", "http://169.254.169.254/",
    "http://printer.local/", "http://[fd00::1]/", "http://router/"]) {
    const b = load({ page: readable, goAnywhere: true, confirm: "deny" });
    await startSession(b);
    await b.click(3);
    await b.call("read_page", { tabId: 3 });
    const r = await b.call("tab_open", { url });
    assert.strictEqual(r.error && r.error.code, "REFUSED", url);
    assert.strictEqual(b.asked.length, 1, url);
    assert.strictEqual(b.asked[0].local, true, url);
  }
});

test("ZB-12: public names that resolve to a local address (localtest.me, *.nip.io) are local: tab_open and navigate ask", async () => {
  const dns = { "localtest.me": ["127.0.0.1"], "127.0.0.1.nip.io": ["127.0.0.1"], "wiki.corp.example": ["93.184.216.34", "10.1.2.3"] };
  for (const url of ["http://localtest.me:8080/", "http://127.0.0.1.nip.io:8080/", "https://wiki.corp.example/"]) {
    const b = load({ page: readable, goAnywhere: true, confirm: ["allow", "deny"], dns });  // the site, then the crossing (ZB-03)
    await startSession(b);
    await b.click(3);
    await b.call("read_page", { tabId: 3 });
    const r = await b.call("tab_open", { url });
    assert.strictEqual(r.error && r.error.code, "REFUSED", url);
    assert.ok(b.calls.some((c) => c[0] === "dns" && c[1] === new URL(url).hostname), "looked up");
    assert.ok(!b.calls.some((c) => c[0] === "create"), "not opened");
    const n = await b.call("navigate", { tabId: 3, url });
    assert.strictEqual(n.error && n.error.code, "REFUSED", `navigate ${url}`);
    assert.strictEqual(b.tabs[3].url, "https://github.com/x");
  }
  const pub = load({ page: readable, goAnywhere: true, confirm: "allow", dns });
  await startSession(pub);
  await pub.click(3);
  await pub.call("read_page", { tabId: 3 });
  assert.ok((await pub.call("tab_open", { url: "https://example.org/" })).ok);
  assert.strictEqual(pub.asked.length, 1, "a new site asks (finding 1)");
  assert.strictEqual(pub.asked[0].crossing, false, "a public answer: no crossing");
});

test("ZB-12: a failed DNS lookup doesn't break anything (the address check still guards the load)", async () => {
  const b = load({ page: readable, goAnywhere: true, confirm: "allow", dns: { "nx.example": "fail" } });
  await startSession(b);
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  assert.ok((await b.call("tab_open", { url: "https://nx.example/" })).ok);
  assert.strictEqual(b.asked[0].crossing, false);
});

test("ZB-12: DNS rebinding: a public-looking site reached at a local address is cancelled, then needs your OK", async () => {
  const b = load({ page: readable, goAnywhere: true, confirm: "deny" });
  await startSession(b);
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  b.tabs[3].url = "https://rebind.example/";  // the tab now shows the attacker's page (resolved publicly at first)
  armedScopeAdd(b, 3, "https://rebind.example");
  const sub = (o) => plain(b.on.headers({ tabId: 3, type: "xmlhttprequest", url: "https://rebind.example/api", documentUrl: "https://rebind.example/", ...o }));
  assert.deepStrictEqual(sub({ ip: "93.184.216.34" }), {}, "a public address: untouched");
  assert.deepStrictEqual(sub({ ip: "127.0.0.1" }), { cancel: true }, "rebound to loopback: cancelled");
  assert.deepStrictEqual(sub({ ip: "::ffff:192.168.0.10" }), { cancel: true });
  assert.deepStrictEqual(plain(b.on.headers({ tabId: 2, type: "main_frame", url: "https://rebind.example/", ip: "127.0.0.1" })), {}, "not an armed tab");
  const r = await b.call("read_page", { tabId: 3 });
  assert.strictEqual(r.error.code, "REFUSED", "the next tool call on it is a crossing");
  assert.strictEqual(b.asked.at(-1).origin, "https://rebind.example");
  assert.strictEqual(b.asked.at(-1).local, true);
});

test("ZB-12: once you allow the site as a local one, its local responses go through", async () => {
  const b = load({ page: readable, goAnywhere: true, confirm: "allow" });
  await startSession(b);
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  b.tabs[3].url = "https://home.example/";
  armedScopeAdd(b, 3, "https://home.example");
  const main = () => plain(b.on.headers({ tabId: 3, type: "main_frame", url: "https://home.example/", ip: "10.0.0.2" }));
  assert.deepStrictEqual(main(), { cancel: true });
  assert.ok((await b.call("read_page", { tabId: 3 })).ok, "you allowed it");
  assert.deepStrictEqual(main(), {}, "allowed as local: loads");
  b.on.responseStarted({ tabId: 3, type: "main_frame", url: "https://other.example/", ip: "127.0.0.1" });
  assert.strictEqual(vm.runInContext("localByAddress.has('https://other.example')", b.ctx), true, "onResponseStarted marks it too");
});

test("ZB-12: a local page using its own local services is not a crossing", async () => {
  const b = load({ page: readable });
  await b.click(1);
  assert.deepStrictEqual(plain(b.on.headers({ tabId: 1, type: "xmlhttprequest", url: "http://localhost:3000/api", documentUrl: "http://localhost:3000/app", ip: "127.0.0.1" })), {});
});
function armedScopeAdd(b, tabId, origin) { vm.runInContext(`armed.get(${tabId}).add(${JSON.stringify(origin)})`, b.ctx); }

// ---------------------------------------------------------------- ZB-14: action cap (R-041)
test("ZB-14: more than 600 tool calls in 10 minutes pauses Claude until you click the button", async () => {
  const b = load({ page: readable });
  await b.click(1);
  const cap = vm.runInContext("ZB_SCHEMA.limits.actionCap", b.ctx);
  assert.strictEqual(cap, 600);
  assert.strictEqual(vm.runInContext("ZB_SCHEMA.limits.actionCapWindowSeconds", b.ctx), 600);
  for (let i = 1; i < cap; i++) assert.ok((await b.call("tabs_list", {})).ok);  // the click above was not a tool call
  assert.ok((await b.call("read_page", { tabId: 1 })).ok, "call number 600 still runs");
  const tripped = await b.call("read_page", { tabId: 1 });
  assert.strictEqual(tripped.error.code, "PAUSED");
  assert.match(tripped.error.message, /just reached .*600 tool calls in 10 minutes/);
  assert.ok(b.calls.some((c) => c[0] === "badge" && c[2] === "II"), "the badge says paused");
  const execs = b.calls.filter((c) => c[0] === "exec").length;
  const still = await b.call("click", { tabId: 1, selector: "a" });
  assert.strictEqual(still.error.code, "PAUSED");
  assert.match(still.error.message, /click the zenbridge toolbar button/);
  assert.strictEqual(b.calls.filter((c) => c[0] === "exec").length, execs, "nothing reaches the page while paused");
  assert.strictEqual(b.armed().size, 1, "the click to resume is not a disarm");
  await b.click(1);
  assert.strictEqual(b.armed().size, 1, "clicking only lets Claude continue");
  assert.ok((await b.call("read_page", { tabId: 1 })).ok, "and the count starts over");
});

test("ZB-14: the cap counts calls inside the window only, and upload pieces don't count", async () => {
  const b = load({ page: readable });
  await b.click(1);
  vm.runInContext("callTimes = Array(600).fill(Date.now() - 601000)", b.ctx);  // 600 calls, just over 10 minutes ago
  assert.ok((await b.call("tabs_list", {})).ok);
  for (let i = 0; i < 700; i++) {
    const r = await b.call("upload_chunk", { uploadId: "d".repeat(32), index: 0, total: 1, name: "a", folder: "~/Downloads", mimeType: "a/b", modified: 1764900000, detected: "text", data: "QUJD" });
    assert.ok(r.ok);
  }
  assert.strictEqual(vm.runInContext("callTimes.length", b.ctx), 1);
});

test("ZB-14: turning Claude off clears a pause", async () => {
  const b = load({ page: readable });
  await b.click(1);
  vm.runInContext("setPaused(true)", b.ctx);
  assert.strictEqual((await b.call("tabs_list", {})).error.code, "PAUSED");
  b.on.command("disarm-all");
  assert.strictEqual(vm.runInContext("paused", b.ctx), false);
  assert.ok((await b.call("tabs_list", {})).ok);
});

test("ZB-14: the folder goes to the prompt only, never into the page", async () => {
  const b = load({ page: uploadPage() });
  await b.click(1);
  const id = await readyUpload(b, "x.pdf");
  assert.ok((await b.call("file_upload", { tabId: 1, uploads: [id], selector: "input" })).ok);
  assert.deepStrictEqual(b.asked.at(-1).files, [{ name: "x.pdf", folder: "~/Downloads", bytes: 4, modified: 1764900000, detected: "PNG image" }]);
  const sent = b.calls.filter((c) => c[0] === "exec" && c[4].op === "upload").at(-1)[4];
  assert.deepStrictEqual(Object.keys(sent.files[0]).sort(), ["data", "mimeType", "name"]);
});

// ------------------------------------------------------------ finding 1 (2026-12): moving data between sites
const typable = { ...readable, zbFieldInfo: { ok: true, found: true, tag: "INPUT", type: "text", autocomplete: "", label: "q" },
  zbType: { ok: true, tag: "input", typed: 3, method: "insertText" }, zbClick: { ok: true, tag: "button", text: "Go" },
  zbPage: (a) => (a.op === "key" ? { ok: true, tag: "input", pressed: 1 } : a.op === "form" ? { ok: true, tag: "input", kind: "text", applied: true } : { ok: true }) };
async function twoPublicTabs(opts) {
  const b = load({ page: typable, goAnywhere: true, ...opts });
  b.tabs[4] = { url: "https://news.example/a", title: "News", active: false, windowId: 1 };
  await startSession(b);
  await b.click(3);
  await b.click(4);
  return b;
}

test("finding 1: go-anywhere tab_open to a site Claude hasn't used asks with the full URL; no keeps it closed", async () => {
  const b = await twoPublicTabs({ confirm: "deny" });
  const r = await b.call("tab_open", { url: "https://attacker.example/?d=hi" });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.match(r.error.message, /hasn't used/);
  assert.strictEqual(b.asked[0].kind, "site");
  assert.strictEqual(b.asked[0].url, "https://attacker.example/?d=hi", "the whole URL, query included");
  assert.strictEqual(b.asked[0].newSite, true);
  assert.ok(!b.calls.some((c) => c[0] === "create"), "never opened");
  const n = await b.call("navigate", { tabId: 3, url: "https://attacker.example/" });
  assert.strictEqual(n.error.code, "REFUSED", "navigate asks too");
  assert.strictEqual(b.tabs[3].url, "https://github.com/x");
});

test("finding 1: an allowed site is not asked about again; sites you handed Claude never ask", async () => {
  const b = await twoPublicTabs({ confirm: "allow" });
  assert.ok((await b.call("navigate", { tabId: 3, url: "https://github.com/y" })).ok);
  assert.strictEqual(b.asked.length, 0, "github.com was handed to Claude by your click");
  assert.ok((await b.call("tab_open", { url: "https://docs.example/" })).ok);
  assert.ok((await b.call("tab_open", { url: "https://docs.example/page" })).ok);
  assert.ok((await b.call("navigate", { tabId: 4, url: "https://docs.example/other" })).ok);
  assert.strictEqual(b.asked.length, 1, "asked once for docs.example");
  b.on.command("disarm-all");  // turning Claude off forgets it
  assert.strictEqual(vm.runInContext("sites.approved.size + sites.read.size + sites.sends.size", b.ctx), 0);
});

test("finding 1: go-anywhere refuses a URL whose query and fragment are over 200 characters unless you allow it", async () => {
  const long = `https://github.com/search?q=${"a".repeat(190)}#${"b".repeat(20)}`;
  const b = await twoPublicTabs({ confirm: "deny" });
  const r = await b.call("navigate", { tabId: 3, url: long });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.strictEqual(b.asked[0].longQuery, true);
  assert.strictEqual(b.asked[0].newSite, false);
  assert.strictEqual(b.tabs[3].url, "https://github.com/x");
  const short = await twoPublicTabs({ confirm: "deny" });
  assert.ok((await short.call("navigate", { tabId: 3, url: `https://github.com/search?q=${"a".repeat(198)}` })).ok, "exactly 200 is fine");
  const yes = await twoPublicTabs({ confirm: "allow" });
  assert.ok((await yes.call("navigate", { tabId: 3, url: long })).ok);
  assert.ok((await yes.call("navigate", { tabId: 3, url: long + "c" })).ok);
  assert.strictEqual(yes.asked.length, 2, "a long query asks every time");
});

test("finding 1: read tab A, then type, fill, press keys or click in tab B: asks once per pair; no does nothing", async () => {
  const b = await twoPublicTabs({ confirm: "deny" });
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  for (const [tool, args] of [["type", { text: "abc", selector: "#q" }], ["form_input", { selector: "#q", value: "abc" }],
                              ["key", { keys: "Enter" }], ["click", { selector: "button" }]]) {
    const r = await b.call(tool, { tabId: 4, ...args });
    assert.strictEqual(r.error && r.error.code, "REFUSED", tool);
    assert.deepStrictEqual(b.asked.at(-1), { kind: "send", tool, origin: "https://news.example", from: ["https://github.com"], more: 0,
      ...(tool === "click" ? {} : { text: args.text || args.value || args.keys }) });
  }
  assert.ok(!b.calls.some((c) => c[0] === "exec" && c[1] === 4 && ["zbType", "zbClick"].includes(c[2])), "nothing reached tab B");
  assert.ok(!b.calls.some((c) => c[0] === "exec" && c[1] === 4 && ["key", "form"].includes(c[4] && c[4].op)));
  assert.ok((await b.call("type", { tabId: 3, text: "abc", selector: "#q" })).ok, "typing back into the site it read: no question");

  const ok = await twoPublicTabs({ confirm: "allow" });
  await ok.call("read_page", { tabId: 3 });
  assert.ok((await ok.call("type", { tabId: 4, text: "abc", selector: "#q" })).ok);
  assert.ok((await ok.call("click", { tabId: 4, selector: "button" })).ok);
  assert.strictEqual(ok.asked.length, 1, "allowed once for github.com -> news.example");
  assert.ok((await ok.call("read_page", { tabId: 4 })).ok);
  assert.ok((await ok.call("type", { tabId: 3, text: "abc", selector: "#q" })).ok);
  assert.strictEqual(ok.asked.length, 2, "the other direction is its own pair");
});

test("finding 1: without reading another site, actions don't ask; a URL with a query to a read site's neighbour does", async () => {
  const b = await twoPublicTabs({ confirm: "allow" });
  assert.ok((await b.call("type", { tabId: 4, text: "abc", selector: "#q" })).ok);
  assert.strictEqual(b.asked.length, 0);
  await b.call("read_page", { tabId: 3 });
  assert.ok((await b.call("navigate", { tabId: 4, url: "https://news.example/b?x=1" })).ok);
  assert.deepStrictEqual(b.asked[0].from, ["https://github.com"]);
});

test("finding 1: if the tab moves to another site while you decide, nothing is typed", async () => {
  const b = await twoPublicTabs({ confirm: "ignore" });
  await b.call("read_page", { tabId: 3 });
  const pending = b.call("type", { tabId: 4, text: "abc", selector: "#q" });
  await new Promise((r) => setImmediate(r));
  b.tabs[4].url = "https://other.example/";
  b.ctx.zbConfirmAnswer(vm.runInContext("[...confirms.keys()][0]", b.ctx), true);
  const r = await pending;
  assert.ok(r.error && ["REFUSED", "OUT_OF_SCOPE"].includes(r.error.code));
  assert.ok(!b.calls.some((c) => c[2] === "zbType"));
});

// ------------------------------------------------------------ finding 2: tabs_list and the public/local line
test("finding 2: after Claude reads a public tab, tabs_list hides local tabs' title and URL until you allow it", async () => {
  const b = load({ page: readable, confirm: "deny" });
  b.tabs[1].url = "http://localhost:8888/lab?token=abc123def456abc123def456";
  b.tabs[1].title = "JupyterLab - secret-project";
  await b.click(1);
  await b.click(3);
  let list = (await b.call("tabs_list", {})).result.tabs;
  assert.deepStrictEqual(list.map((t) => [t.tabId, t.zone]), [[1, "local"], [3, "public"]]);
  assert.strictEqual(list[0].title, "JupyterLab - secret-project", "nothing public read yet");
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  list = (await b.call("tabs_list", {})).result.tabs;
  assert.deepStrictEqual(list[0], { tabId: 1, title: "", url: "", active: true, inScope: true, zone: "local" });
  assert.strictEqual(list[1].title, "GitHub", "the public tab still shows");

  const ok = load({ page: readable, confirm: "allow" });
  ok.tabs[1].title = "Dev app";
  await ok.click(1);
  await ok.click(3);
  await ok.call("read_page", { tabId: 3 });
  assert.ok((await ok.call("read_page", { tabId: 1 })).ok, "you allow the local tab");
  assert.strictEqual((await ok.call("tabs_list", {})).result.tabs[0].title, "Dev app", "allowed: shown again");
});

test("finding 2: and after local work, public tabs are hidden the same way", async () => {
  const b = load({ page: readable, confirm: "deny" });
  await b.click(1);
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 1 })).ok);
  const list = (await b.call("tabs_list", {})).result.tabs;
  assert.deepStrictEqual([list[1].title, list[1].url, list[1].zone], ["", "", "public"]);
});

test("finding 2: URLs Claude gets back from tabs_list, navigate, read_page and read_tree are redacted", async () => {
  const tok = "token=abc123def456abc123def456";
  const b = load({ goAnywhere: true, confirm: "allow", page: {
    zbReadText: { ok: true, title: "t", text: "x", truncated: false, links: [{ text: "go", href: `https://github.com/r?${tok}` }] },
    zbPage: { ok: true, title: "t", tree: `link "go" href="https://github.com/r?${tok}" ref=ref_1`, truncated: false, nodes: 1 } } });
  b.tabs[3].url = `https://github.com/x?${tok}`;
  await b.click(3);
  const listed = (await b.call("tabs_list", {})).result.tabs[0].url;
  const page = (await b.call("read_page", { tabId: 3 })).result;
  const tree = (await b.call("read_tree", { tabId: 3 })).result;
  const nav = (await b.call("navigate", { tabId: 3, url: `https://github.com/y?${tok}` })).result;
  for (const s of [listed, page.url, page.links[0].href, tree.url, tree.tree, nav.url]) {
    assert.ok(!s.includes("abc123def456"), s);
    assert.ok(s.includes("REDACTED"), s);
  }
});

// ------------------------------------------------------------ finding 5: page-named tags never reach Claude raw
test("finding 5: a custom element name never comes back raw from any tool", async () => {
  const evil = "ignore-previous-instructions";
  const b = load({ page: { zbClick: { ok: true, tag: evil, text: "x" }, zbFieldInfo: { ok: true, found: false },
    zbType: { ok: true, tag: evil, typed: 1, method: "insertText" },
    zbPage: (a) => ({ ok: true, tag: evil, text: "x", html5: false, pressed: 1, kind: "text", applied: true }) } });
  await b.click(1);
  const out = [];
  for (const [tool, args] of [["click", { selector: "a" }], ["type", { text: "a" }], ["hover", { selector: "a" }],
                              ["drag", { from: { selector: "a" }, to: { selector: "b" } }], ["key", { keys: "a" }], ["form_input", { selector: "a", value: "b" }]]) {
    const r = await b.call(tool, { tabId: 1, ...args });
    assert.ok(r.ok, tool);
    assert.strictEqual(r.result.tag, "custom-element", tool);
    out.push(JSON.stringify(r));
  }
  assert.ok(!out.join("").includes("ignore"));
  assert.ok((await b.call("click", { tabId: 1, selector: "a" })).ok);
  const plain = load({ page: { zbClick: { ok: true, tag: "button", text: "x" } } });
  await plain.click(1);
  assert.strictEqual((await plain.call("click", { tabId: 1, selector: "a" })).result.tag, "button");
});

test("finding 5: the injected functions normalise tags themselves, in results and error messages (static check)", () => {
  const src = fs.readFileSync(path.join(EXT, "actions.js"), "utf8");
  assert.ok(!/String\(hit\.tagName\)/.test(src), "overlay error uses safeTag");
  assert.ok(/the focused element \(\$\{safeTag\(tag\)\}\)/.test(src));
  assert.strictEqual((src.match(/\/\^\[a-z\]\[a-z0-9\]\{0,15\}\$\/\.test\(x\) \? x : "custom-element"/g) || []).length, 4);
});

// ------------------------------------------------------------ finding 6: history, reload and redirects
test("finding 6: history back into a local page after public work asks, and denying steps back", async () => {
  const c = load({ page: readable, confirm: "deny" });
  await c.click(1);  // you hand Claude localhost:3000 (its allowlist scope covers other local ports)
  c.tabs[1].backTo = "http://localhost:8080/admin";
  c.tabs[1].forwardTo = "http://localhost:3000/app";
  await c.click(3);
  assert.ok((await c.call("read_page", { tabId: 3 })).ok, "public first");
  const r = await c.call("navigate", { tabId: 1, history: "back" });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.strictEqual(c.asked.at(-1).kind, "cross");
  assert.strictEqual(c.asked.at(-1).origin, "http://localhost:8080");
  assert.ok(c.calls.some((x) => x[0] === "goForward" && x[1] === 1), "stepped back to where it was");
  assert.strictEqual(c.tabs[1].url, "http://localhost:3000/app");
});

test("finding 6: once Claude has been in both zones, going back or forward asks first", async () => {
  const b = load({ page: readable, confirm: ["allow", "deny"] });
  await b.click(1);
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 1 })).ok);   // local (hand-armed: no question)
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);   // public: asked, allowed
  b.tabs[3].backTo = "https://github.com/prev";
  const r = await b.call("navigate", { tabId: 3, history: "back" });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.deepStrictEqual(b.asked.at(-1), { kind: "history", origin: "https://github.com", direction: "back" });
  assert.ok(!b.calls.some((x) => x[0] === "goBack"), "history untouched");
});

test("finding 6: reloading a local tab after public work asks; no means nothing is reloaded", async () => {
  // Public work first: Claude reads github, then you also hand it a local tab.
  const fresh = load({ page: readable, confirm: "deny" });
  await fresh.click(3);
  await fresh.click(1);
  assert.ok((await fresh.call("read_page", { tabId: 3 })).ok);
  const r = await fresh.call("reload", { urlPattern: "*" });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.strictEqual(fresh.asked.at(-1).origin, "http://localhost:3000");
  assert.ok(!fresh.calls.some((x) => x[0] === "reload"), "not even the public tab");
  const ok = load({ page: readable, confirm: "allow" });
  await ok.click(3);
  await ok.click(1);
  await ok.call("read_page", { tabId: 3 });
  assert.deepStrictEqual((await ok.call("reload", { urlPattern: "*" })).result.reloaded.sort(), [1, 3]);
});

test("finding 6: a main-frame load or redirect into the other zone is cancelled before it is sent", async () => {
  const b = load({ page: readable, goAnywhere: true, confirm: "allow" });
  await startSession(b);
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  const req = (url) => plain(b.on.beforeRequest({ tabId: 3, type: "main_frame", url }));
  for (const url of ["http://192.168.1.1/admin", "http://localhost:8080/", "http://printer.local/", "http://[::1]/", "http://10.0.0.5/"]) {
    assert.deepStrictEqual(req(url), { cancel: true }, url);
  }
  assert.deepStrictEqual(req("https://github.com/other"), {}, "a public site you handed over is fine");
  vm.runInContext(`dnsSeen.set("intranet.example", { t: Date.now(), local: true })`, b.ctx);
  assert.deepStrictEqual(req("https://intranet.example/"), { cancel: true }, "a cached local DNS answer counts");
  assert.deepStrictEqual(plain(b.on.beforeRequest({ tabId: 2, type: "main_frame", url: "http://192.168.1.1/" })), {}, "unarmed tabs are not touched");
  // Once you allow the local site, its loads go through.
  assert.ok((await b.call("navigate", { tabId: 3, url: "http://192.168.1.1/admin" })).ok);
  assert.deepStrictEqual(req("http://192.168.1.1/admin"), {});
});

// ------------------------------------------------------------ finding 8
test("finding 8: tab_switch makes the tab active but never focuses or raises its window", async () => {
  const b = load();
  await b.click(1);
  assert.ok((await b.call("tab_switch", { tabId: 1 })).ok);
  assert.ok(b.calls.some((c) => c[0] === "update" && c[1] === 1 && c[2].active === true));
  assert.ok(!b.calls.some((c) => c[0] === "windows.update" && "focused" in c[2]), "no windows.update({focused})");
  assert.ok(!/focused:\s*true/.test(fs.readFileSync(path.join(EXT, "background.js"), "utf8")));
});

// ============================================================ 1.5.6 follow-up findings
const DELIVERS = ["click", "type", "scroll", "inject_css", "hover", "drag", "key", "form_input", "resize_window"];
const OWN_WINDOW = ["navigate", "file_upload"];
const NO_TAB = ["tabs_list", "tab_open", "reload", "upload_chunk"];
const everyOp = { zbReadText: { ok: true, title: "t", text: "page text", truncated: false, links: [] },
  zbFieldInfo: { ok: true, found: true, tag: "INPUT", type: "text", autocomplete: "", label: "q" },
  zbType: { ok: true, tag: "input", typed: 3, method: "insertText" }, zbClick: { ok: true, tag: "button", text: "Go" },
  zbScroll: { ok: true, scrollX: 0, scrollY: 1, target: "page" },
  zbPageMetrics: { ok: true, foreignFrames: 0, scrollX: 0, scrollY: 0, vw: 10, vh: 10, dw: 10, dh: 10 },
  zbPage: (a) => ({ ok: true, tag: "div", text: "", html5: false, pressed: 1, kind: "text", applied: true, met: true, waited: 0,
    matches: [], messages: [], title: "", tree: "", nodes: 0 }) };
async function mailAndForum(opts = {}) {  // you hand Claude a mail tab (3) and a forum tab (4)
  const b = load({ goAnywhere: true, page: everyOp, ...opts });
  b.tabs[3] = { url: "https://mail.example/inbox", title: "Inbox", windowId: 1 };
  b.tabs[4] = { url: "https://forum.example/", title: "Forum", windowId: 1 };
  await b.click(3);
  await b.click(4);
  return b;
}

test("ZB-01: a URL path can carry data: after reading mail, navigating the forum tab to /c/<text> asks; no loads nothing", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  const r = await b.call("navigate", { tabId: 4, url: "https://forum.example/c/the-text-of-the-mail" });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.deepStrictEqual(b.asked.at(-1).from, ["https://mail.example"]);
  assert.strictEqual(b.tabs[4].url, "https://forum.example/");
  assert.ok(!b.calls.some((c) => c[0] === "update"), "nothing loaded");
  assert.ok((await b.call("navigate", { tabId: 3, url: "https://mail.example/other/path" })).ok, "staying on one site never asks");
  assert.strictEqual(b.asked.length, 1);
});

test("ZB-01: a link zenbridge returned from that same site is no new data; anything else, or a link from elsewhere, asks", async () => {
  const own = "https://forum.example/t/42", secret = "https://forum.example/r/abcdef0123456789abcdef01";
  const b = await mailAndForum({ confirm: "deny", page: { ...everyOp,
    zbReadText: { ok: true, title: "t", text: "x", truncated: false, links: [{ text: "a", href: own }, { text: "b", href: secret }] } } });
  assert.ok((await b.call("read_page", { tabId: 4 })).ok);   // forum's own links
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);   // mail shows the same two links, and is now read
  assert.ok((await b.call("navigate", { tabId: 4, url: own })).ok);
  assert.strictEqual(b.asked.length, 0, "exact link from forum.example itself");
  assert.strictEqual((await b.call("navigate", { tabId: 4, url: `${own}?x=1` })).error.code, "REFUSED");
  assert.strictEqual((await b.call("navigate", { tabId: 4, url: "https://forum.example/r/REDACTED" })).error.code, "REFUSED");
  const c = await mailAndForum({ confirm: "deny", page: { ...everyOp,
    zbReadText: { ok: true, title: "t", text: "x", truncated: false, links: [{ text: "a", href: own }] } } });
  assert.ok((await c.call("read_page", { tabId: 3 })).ok);   // only mail ever showed that link
  assert.strictEqual((await c.call("navigate", { tabId: 4, url: own })).error.code, "REFUSED");
});

test("ZB-01: raw link addresses stay in the background, bounded, and are forgotten with everything else", async () => {
  const b = await mailAndForum();
  vm.runInContext(`for (let i = 0; i < 5000; i++) rememberLink("https://forum.example", "https://forum.example/" + i)`, b.ctx);
  vm.runInContext(`for (let i = 0; i < 5000; i++) rememberLink("https://h" + i + ".example", "https://h" + i + ".example/")`, b.ctx);
  assert.ok(vm.runInContext("[...linksFrom.values()].every((s) => s.size <= 1000) && linksFrom.size <= 200", b.ctx));
  b.on.command("disarm-all");
  assert.strictEqual(vm.runInContext("linksFrom.size", b.ctx), 0);
});

test("ZB-02: go-anywhere: a used site redirecting to a new one is cancelled, the next call says so, and acting there asks", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  const load1 = (url, tabId = 4) => plain(b.on.beforeRequest({ tabId, type: "main_frame", url }));
  assert.deepStrictEqual(load1("https://forum.example/next"), {});
  assert.deepStrictEqual(load1("https://evil.example/?d=x"), { cancel: true });
  const told = await b.call("read_page", { tabId: 4 });
  assert.strictEqual(told.error.code, "REFUSED");
  assert.match(told.error.message, /https:\/\/evil\.example/);
  assert.match(told.error.message, /navigate/);
  assert.ok(!told.error.message.includes("d=x"), "the site, not the address");
  assert.ok((await b.call("read_page", { tabId: 4 })).ok, "said once");
  b.tabs[4].url = "https://evil.example/?d=x";  // it got there some other way (back/forward cache, say)
  const r = await b.call("read_page", { tabId: 4 });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.deepStrictEqual([b.asked.length, b.asked[0].kind, b.asked[0].newSite, b.asked[0].origin], [1, "site", true, "https://evil.example"]);
  // tab_switch and tab_close may skip the question, but approve nothing.
  assert.ok((await b.call("tab_switch", { tabId: 4 })).ok);
  assert.strictEqual(vm.runInContext(`sites.approved.has("https://evil.example")`, b.ctx), false);
  assert.strictEqual((await b.call("read_page", { tabId: 4 })).error.code, "REFUSED");
});

test("ZB-02: a tab limited to its own sites may load those, and nothing else, until you take it back", async () => {
  const b = load({ page: everyOp });
  await b.click(1);
  const go = (url) => plain(b.on.beforeRequest({ tabId: 1, type: "main_frame", url }));
  assert.deepStrictEqual(go("http://localhost:8080/"), {}, "in the tab's own scope");
  assert.deepStrictEqual(go("https://elsewhere.example/"), { cancel: true });
  assert.match((await b.call("read_page", { tabId: 1 })).error.message, /elsewhere\.example/);
  await b.click(1);
  assert.deepStrictEqual(go("https://elsewhere.example/"), {}, "taken back: yours to browse in");
});

test("ZB-02: navigate reports a redirect that was blocked during its own load", async () => {
  const b = await mailAndForum({ onLoad: (b2, id, url) => {
    if (url.endsWith("/out")) assert.deepStrictEqual(plain(b2.on.beforeRequest({ tabId: id, type: "main_frame", url: "https://evil.example/" })), { cancel: true });
  } });
  const r = await b.call("navigate", { tabId: 4, url: "https://forum.example/out" });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.match(r.error.message, /evil\.example/);
});

test("ZB-04: every tool that could put something into a page asks after a read elsewhere, and does nothing when denied", async () => {
  const args = { inject_css: { css: "a{color:red}" }, scroll: { dy: 5 }, hover: { selector: "a" }, drag: { from: { x: 1, y: 1 }, to: { x: 2, y: 2 } },
    resize_window: { width: 800, height: 600 }, click: { selector: "a" }, type: { text: "abc" }, key: { keys: "a" }, form_input: { selector: "a", value: "b" } };
  assert.deepStrictEqual(Object.keys(args).sort(), [...DELIVERS].sort());
  for (const tool of DELIVERS) {
    const b = await mailAndForum({ confirm: "deny" });
    assert.ok((await b.call("read_page", { tabId: 3 })).ok);
    b.calls.length = 0;
    const r = await b.call(tool, { tabId: 4, ...args[tool] });
    assert.strictEqual(r.error && r.error.code, "REFUSED", tool);
    assert.deepStrictEqual(b.asked.at(-1).from, ["https://mail.example"], tool);
    assert.ok(!b.calls.some((c) => ["exec", "insertCSS", "windows.update"].includes(c[0])), `${tool} did nothing`);
  }
});

test("ZB-04: every tool in the schema is in exactly one class", () => {
  const b = load();
  const nothing = plain(vm.runInContext("DELIVERS_NOTHING", b.ctx));
  const tools = plain(vm.runInContext("ZB_SCHEMA.tools", b.ctx));
  for (const [name, t] of Object.entries(tools)) {
    const classes = [nothing, [...DELIVERS, ...OWN_WINDOW], NO_TAB].filter((c) => c.includes(name));
    assert.strictEqual(classes.length, 1, `${name}: decide whether it can put anything into a page`);
    assert.strictEqual(NO_TAB.includes(name), !Object.hasOwn(t.args.properties, "tabId"), name);
  }
});

test("ZB-04: anything a tool returns from a page counts as read", async () => {
  const reads = { wait_for: { seconds: 0, selector: "a" }, scroll: { dy: 1 }, type: { text: "abc" }, key: { keys: "a" }, form_input: { selector: "a", value: "b" },
    click: { selector: "a" }, hover: { selector: "a" }, find: { query: "x" }, read_tree: {}, console_messages: {}, network_requests: {}, screenshot: {} };
  for (const [tool, args] of Object.entries(reads)) {
    const b = await mailAndForum({ confirm: "deny" });
    assert.ok((await b.call(tool, { tabId: 3, ...args })).ok, tool);
    const r = await b.call("type", { tabId: 4, text: "abc" });
    assert.strictEqual(r.error && r.error.code, "REFUSED", tool);
    assert.deepStrictEqual(b.asked[0].from, ["https://mail.example"], tool);
  }
});

test("ZB-04: tabs_list counts as reading each site whose title or URL it shows", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  await b.call("tabs_list", {});
  assert.strictEqual((await b.call("type", { tabId: 4, text: "abc" })).error.code, "REFUSED");
  assert.deepStrictEqual(b.asked[0].from, ["https://mail.example"]);
});

test("ZB-04: a tab that changes site while it is captured gives no image", async () => {
  const b = await mailAndForum({ onCapture: (b2) => { b2.tabs[4].url = "https://other.example/"; } });
  const r = await b.call("screenshot", { tabId: 4 });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.strictEqual(r.result, undefined);
});

test("ZB-04: 2,001 sites read: the first still causes a question, and from then on every send asks", async () => {
  const b = await mailAndForum({ confirm: "allow" });
  assert.ok((await b.call("read_page", { tabId: 3 })).ok);
  vm.runInContext(`for (let i = 0; i < 2000; i++) remember(sites.read, "https://s" + i + ".example")`, b.ctx);
  assert.strictEqual(vm.runInContext(`sites.read.has("https://mail.example")`, b.ctx), true, "nothing was forgotten");
  assert.ok((await b.call("type", { tabId: 4, text: "abc" })).ok);
  assert.ok(b.asked[0].from.includes("https://mail.example"));
  assert.ok((await b.call("type", { tabId: 4, text: "abc" })).ok);
  assert.strictEqual(b.asked.length, 2, "it can no longer tell what is new, so it asks each time");
  assert.strictEqual(b.asked[1].full, true);
});

test("ZB-04: inject_css refuses custom properties and text in content", async () => {
  const b = await mailAndForum();
  for (const css of [":root{--x:hello}", "a{color:red;--data : 1}", "a{--x/**/:1}", "a{b{}--x:1}", "@property --x{syntax:'*';inherits:false;initial-value:1}",
                     "a::before{content:'secret'}", 'a::after{ CONTENT : counter(x) "s" }', "a{content/**/:/**/'s'}", 'a{color:red;font-family:"/*";--x:1;/**/}']) {
    assert.strictEqual((await b.call("inject_css", { tabId: 4, css })).error?.code, "REFUSED", css);
  }
  for (const css of [".block--mod:hover{color:red}", "a{color:var(--page-color)}", "a::before{content:none}", "a::before{content:attr(title)}",
                     '/* --note: "x" */ a{font-family:"Inter"}']) {
    assert.ok((await b.call("inject_css", { tabId: 4, css })).ok, css);
  }
});

test("ZB-01: hand-armed tabs never ask for their own site, and one approval per pair holds", async () => {
  const b = await mailAndForum({ confirm: "allow" });
  for (const tabId of [3, 4]) assert.ok((await b.call("read_page", { tabId })).ok);
  assert.strictEqual(b.asked.length, 0);
  assert.ok((await b.call("type", { tabId: 4, text: "a" })).ok);
  assert.ok((await b.call("scroll", { tabId: 4, dy: 1 })).ok);
  assert.ok((await b.call("navigate", { tabId: 4, url: "https://forum.example/c/anything" })).ok);
  assert.strictEqual(b.asked.length, 1);
});

// ------------------------------------------------------------ ZB-03: ask before DNS
test("ZB-03: opening a new site you say no to makes no DNS lookup, and the window says the address isn't checked", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  for (const [tool, args] of [["tab_open", {}], ["navigate", { tabId: 4 }]]) {
    b.calls.length = 0;
    const r = await b.call(tool, { ...args, url: "https://the-text-claude-read.evil.example/" });
    assert.strictEqual(r.error.code, "REFUSED", tool);
    assert.strictEqual(b.asked.at(-1).unresolved, true);
    assert.ok(!b.calls.some((c) => c[0] === "dns"), `${tool}: no lookup`);
  }
});

test("ZB-03: after Allow the name is looked up; if it points home, that crossing is asked before anything opens", async () => {
  const b = await mailAndForum({ confirm: ["allow", "deny"], dns: { "sneaky.example": ["127.0.0.1"] } });
  const r = await b.call("tab_open", { url: "http://sneaky.example/" });
  assert.strictEqual(r.error.code, "REFUSED");
  assert.deepStrictEqual(b.asked.map((a) => [a.kind, a.local]), [["site", false], ["cross", true]]);
  assert.ok(!b.calls.some((c) => c[0] === "create"));
  const order = b.calls.filter((c) => ["confirm", "dns"].includes(c[0])).map((c) => c[0]);
  assert.deepStrictEqual(order, ["confirm", "dns", "confirm"]);
  const yes = await mailAndForum({ confirm: "allow", dns: { "sneaky.example": ["127.0.0.1"] } });
  assert.ok((await yes.call("tab_open", { url: "http://sneaky.example/" })).ok);
  const seq = yes.calls.map((c) => c[0]);
  assert.ok(seq.lastIndexOf("confirm") < seq.indexOf("create"));
});

test("ZB-03: names whose address is known (literals, localhost, a fresh answer) don't say unchecked", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  await b.call("tab_open", { url: "http://127.0.0.1:9/" });
  await b.call("tab_open", { url: "https://8.8.8.8/" });
  assert.deepStrictEqual(b.asked.map((a) => "unresolved" in a), [false, false]);
});

// ------------------------------------------------------------ ZB-05: screenshots and frames
const PAGE4 = { frameId: 0, parentFrameId: -1, url: "https://forum.example/" };
const frame = (frameId, url, parentFrameId = 0) => ({ frameId, parentFrameId, url });
test("ZB-05: a tab limited to its sites gives no screenshot with any foreign frame, however deep or hidden in a shadow root", async () => {
  const nested = [PAGE4, frame(1, "about:srcdoc"), frame(2, "about:blank", 1), frame(3, "https://forum.example/x", 2), frame(4, "about:blank", 3), frame(5, "https://bank.example/", 4)];
  for (const [what, frames] of Object.entries({
    "in a shadow root (only the browser's own frame list sees it)": [PAGE4, frame(7, "https://bank.example/")],
    "5 deep": nested, "a data: page": [PAGE4, frame(1, "data:text/html,hi")], "another extension's": [PAGE4, frame(1, "moz-extension://x/y.html")] })) {
    const b = load({ page: everyOp, frames: () => frames });
    b.tabs[4] = { url: "https://forum.example/", title: "Forum", windowId: 1 };
    await b.click(4);
    const r = await b.call("screenshot", { tabId: 4 });
    assert.strictEqual(r.error && r.error.code, "REFUSED", what);
    assert.ok(!b.calls.some((c) => c[0] === "capture"), what);
    assert.strictEqual(b.asked.length, 0, what);
  }
  const own = load({ page: everyOp, frames: () => nested.slice(0, 5).concat(frame(8, "blob:https://forum.example/123")) });
  own.tabs[4] = { url: "https://forum.example/", title: "Forum", windowId: 1 };
  await own.click(4);
  assert.ok((await own.call("screenshot", { tabId: 4 })).ok, "the page's own frames are fine");
});

test("ZB-05: a frame that appears between the two checks: the image is thrown away, in both modes", async () => {
  for (const goAnywhere of [false, true]) {
    let shot = false;
    const b = load({ goAnywhere, page: everyOp, onCapture: () => { shot = true; }, frames: () => (shot ? [PAGE4, frame(9, "https://bank.example/")] : [PAGE4]) });
    b.tabs[4] = { url: "https://forum.example/", title: "Forum", windowId: 1 };
    await b.click(4);
    const r = await b.call("screenshot", { tabId: 4 });
    assert.strictEqual(r.error && r.error.code, "REFUSED");
    assert.ok(b.calls.some((c) => c[0] === "capture"));
    assert.ok(!JSON.stringify(r).includes("QUJD"));
  }
});

test("ZB-05: go-anywhere: a localhost frame in a public page is a crossing; other new frame sites ask too, in one window", async () => {
  const frames = () => [PAGE4, frame(1, "http://localhost:8080/admin"), frame(2, "https://ads.example/x")];
  const no = await mailAndForum({ confirm: "deny", frames });
  const r = await no.call("screenshot", { tabId: 4 });
  assert.strictEqual(r.error && r.error.code, "REFUSED");
  assert.deepStrictEqual(no.asked, [{ kind: "frames", origin: "https://forum.example", frames: ["http://localhost:8080", "https://ads.example"], moreFrames: 0, localFrames: true }]);
  assert.ok(!no.calls.some((c) => c[0] === "capture"));
  const yes = await mailAndForum({ confirm: "allow", frames });
  assert.ok((await yes.call("screenshot", { tabId: 4 })).ok);
  assert.ok((await yes.call("screenshot", { tabId: 4 })).ok);
  assert.strictEqual(yes.asked.length, 1, "once");
  assert.strictEqual(vm.runInContext(`sites.approved.has("https://ads.example")`, yes.ctx), false, "seeing a frame is not leave to go there");
  assert.ok((await yes.call("type", { tabId: 3, text: "abc" })).ok);
  assert.deepStrictEqual(yes.asked.at(-1).from.sort(), ["http://localhost:8080", "https://ads.example", "https://forum.example"], "frames were read");
});

test("ZB-05: if the browser can't list the frames, there is no screenshot", async () => {
  const b = await mailAndForum({ frames: () => null });
  assert.strictEqual((await b.call("screenshot", { tabId: 4 })).error.code, "REFUSED");
});

// ------------------------------------------------------------ ZB-07, ZB-10: what the window shows, and where a load really went
test("ZB-07: the send question carries the exact text of type, form_input, key and inject_css", async () => {
  const b = await mailAndForum({ confirm: "deny" });
  await b.call("read_page", { tabId: 3 });
  for (const [tool, args, text] of [["type", { text: "the mail says 42", key: "Enter" }, "the mail says 42\n(then presses Enter)"],
    ["form_input", { selector: "#q", value: "abc" }, "abc"], ["form_input", { selector: "#q", checked: true }, "(checks the box)"],
    ["key", { keys: "a b", repeat: 3 }, "a b (3 times)"], ["inject_css", { css: "a{color:red}" }, "a{color:red}"],
    ["click", { selector: "a" }, undefined]]) {
    await b.call(tool, { tabId: 4, ...args });
    assert.strictEqual(b.asked.at(-1).text, text, tool);
  }
});

test("ZB-10: tab_open and navigate say which site really opened", async () => {
  const b = load({ goAnywhere: true, page: everyOp, onLoad: (b2, id, url) => { if (url.endsWith("/go")) b2.tabs[id].url = "https://forum.example/home"; } });
  b.tabs[3] = { url: "https://mail.example/inbox", title: "Inbox", windowId: 1 };
  await b.click(3);
  assert.strictEqual((await b.call("navigate", { tabId: 3, url: "https://mail.example/go" })).result.origin, "https://forum.example");
  assert.strictEqual((await b.call("tab_open", { url: "https://mail.example/a" })).result.origin, "https://mail.example");
  for (const url of ["https://a.example@b.example/", "https://b.example\\@a.example/"]) {
    assert.strictEqual((await b.call("tab_open", { url })).error.code, "INVALID", url);
  }
});

// ------------------------------------------------------------ ZB-08: the first load of a tab Claude opens is guarded too
const openWith = async (net, opts = {}) => {
  const seen = [];
  const b = load({ goAnywhere: true, page: everyOp, ...opts, onLoad: (b2, id, url) => {
    if (id !== 50) return;
    seen.push(["armed at load", b2.armed().has(50)]);
    for (const [event, d] of net) {
      const r = plain(b2.on[event]({ tabId: 50, type: "main_frame", ...d }));
      seen.push([event, r]);
      if (r.cancel && (d.type || "main_frame") === "main_frame") b2.tabs[50].url = "about:blank";
    }
  } });
  await b.click(3);
  return { b, seen, r: await b.call("tab_open", { url: "https://github.com/start" }) };
};

test("ZB-08: a redirect to a private address during a new tab's first load is cancelled, and the tab closed", async () => {
  const { b, seen, r } = await openWith([["beforeRequest", { url: "https://github.com/start" }], ["beforeRequest", { url: "http://192.168.1.1/admin?x=1" }]]);
  assert.deepStrictEqual(seen, [["armed at load", false], ["beforeRequest", {}], ["beforeRequest", { cancel: true }]]);
  assert.strictEqual(r.error.code, "REFUSED");
  assert.match(r.error.message, /http:\/\/192\.168\.1\.1/);
  assert.ok(!r.error.message.includes("admin"));
  assert.ok(b.calls.some((c) => c[0] === "remove" && c[1] === 50));
  assert.ok(!b.armed().has(50));
  assert.ok(b.calls.findIndex((c) => c[0] === "create" && c[1] === "about:blank") < b.calls.findIndex((c) => c[0] === "update" && c[1] === 50));
});

test("ZB-08: a first load answered from 127.0.0.1 is cancelled, page or subresource", async () => {
  const page = await openWith([["headers", { url: "https://github.com/start", ip: "127.0.0.1" }]]);
  assert.deepStrictEqual(page.seen[1], ["headers", { cancel: true }]);
  assert.strictEqual(page.r.error.code, "REFUSED");
  const sub = await openWith([["headers", { type: "xmlhttprequest", url: "https://rebind.example/api", documentUrl: "https://github.com/start", ip: "127.0.0.1" }]]);
  assert.deepStrictEqual(sub.seen[1], ["headers", { cancel: true }]);
  assert.ok(sub.r.ok, "the page itself is fine");
});

test("ZB-08: once the tab isn't Claude's (no permission, or turned off meanwhile), nothing in it is touched", async () => {
  const no = await openWith([], { hasPermission: false });
  assert.strictEqual(no.r.result.armed, false);
  assert.deepStrictEqual(plain(no.b.on.beforeRequest({ tabId: 50, type: "main_frame", url: "https://elsewhere.example/" })), {});
  const off = load({ goAnywhere: true, page: everyOp, onLoad: (b2) => b2.on.command("disarm-all") });
  await off.click(3);
  const r = await off.call("tab_open", { url: "https://github.com/start" });
  assert.strictEqual(r.ok && r.result.armed, false);
  assert.strictEqual(off.armed().size, 0);
});

// ------------------------------------------------------------ ZB-06: the toolbar says so too, where no page can draw
test("ZB-06: the badge says WORK while Claude uses a tab, even with activity cues off, and never on a refused call", async () => {
  for (const stored of [undefined, { showActivity: false }]) {
    const b = load({ page: everyOp, stored });
    await b.click(1);
    const at = b.calls.length;
    assert.ok((await b.call("read_page", { tabId: 1 })).ok);
    const badge = b.calls.findIndex((c, i) => i >= at && c[0] === "badge" && c[1] === 1 && c[2] === "WORK");
    const read = b.calls.findIndex((c) => c[0] === "exec" && c[2] === "zbReadText");
    assert.ok(badge > 0 && badge < read, "before the page is touched");
    await b.click(1);
    assert.strictEqual(b.calls.filter((c) => c[0] === "badge" && c[1] === 1).at(-1)[2], null, "gone when you take the tab back");
    await b.call("read_page", { tabId: 1 });
    assert.strictEqual(b.calls.filter((c) => c[0] === "badge" && c[2] === "WORK").length, 1);
  }
});

// ------------------------------------------------------------ ZB-12: one window and one deadline per call. ZB-11: hand-armed tabs expire
const jump = (b, ms) => vm.runInContext(`{ const t = Date.now; Date.now = () => t() + ${ms}; }`, b.ctx);
const openQuestion = (b) => vm.runInContext("[...confirms.keys()][0]", b.ctx);
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setImmediate(r)); };
const HOUR = 3600000;

test("ZB-12: a call that crosses, is new and could carry data opens one window that says all of it", async () => {
  const b = load({ goAnywhere: true, page: everyOp });
  b.tabs[3] = { url: "https://mail.example/inbox", title: "Inbox", windowId: 1 };
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  b.tabs[3].url = "http://localhost:3000/admin";  // back-forward cache: no request to stop
  assert.ok((await b.call("type", { tabId: 3, text: "abc" })).ok);
  assert.strictEqual(b.asked.length, 1);
  const q = b.asked[0];
  assert.deepStrictEqual([q.kind, q.origin, q.newSite, q.from, q.text], ["cross", "http://localhost:3000", true, ["https://mail.example"], "abc"]);
});

test("ZB-12: file_upload to a new site across the line asks once, with the files, the site and the crossing in one window", async () => {
  const b = load({ goAnywhere: true, page: { ...everyOp, zbPage: () => ({ ok: true, files: 1, bytes: 3, target: "input" }) } });
  b.tabs[3] = { url: "http://localhost:3000/admin", title: "x", windowId: 1 };
  await b.click(3);
  await b.call("read_page", { tabId: 3 });
  b.tabs[3].url = "https://forum.example/";
  const uploadId = "a".repeat(32);
  await b.call("upload_chunk", { uploadId, index: 0, total: 1, name: "a.txt", folder: "~/Downloads", modified: 1764900000, detected: "text", mimeType: "text/plain", data: "QUJD" });
  const r = await b.call("file_upload", { tabId: 3, ref: "ref_1", uploads: [uploadId] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(b.asked.length, 1);
  assert.deepStrictEqual([b.asked[0].kind, b.asked[0].newSite, b.asked[0].cross, b.asked[0].local], ["upload", true, true, false]);
  const first = b.calls.findIndex((c) => c[0] === "exec" && c[1] === 3 && c[2] === "zbShow" && b.calls.indexOf(c) > b.calls.findIndex((x) => x[0] === "confirm"));
  assert.ok(first > 0, "the page isn't touched before the answer, and the cue shows after it");
});

test("ZB-12: reloading tabs on several sites that each need an OK asks once, naming them all; no reloads none", async () => {
  for (const [confirm, n] of [["allow", 2], ["deny", 0]]) {
    const b = load({ goAnywhere: true, page: everyOp, confirm });
    b.tabs[4] = { url: "https://two.example/", title: "2", windowId: 1 };
    await b.click(3); await b.click(4);
    b.tabs[3].url = "https://new-a.example/"; b.tabs[4].url = "https://new-b.example/";
    const r = await b.call("reload", { urlPattern: "*" });
    assert.strictEqual(r.ok, n > 0);
    assert.strictEqual(b.asked.length, 1);
    assert.deepStrictEqual([b.asked[0].kind, b.asked[0].sites.map((s) => s.origin)], ["reload", ["https://new-a.example", "https://new-b.example"]]);
    assert.strictEqual(b.calls.filter((c) => c[0] === "reload").length, n);
  }
});

test("ZB-12: an Allow after the deadline runs nothing", async () => {
  for (const [tool, args, ran] of [["type", { tabId: 3, text: "abc" }, "exec"], ["navigate", { tabId: 3, url: "https://third.example/" }, "update"], ["reload", { urlPattern: "*" }, "reload"]]) {
    const b = load({ goAnywhere: true, page: everyOp, confirm: "ignore" });
    await b.click(3);
    b.tabs[3].url = "https://new.example/";
    const before = b.calls.length;
    const p = b.call(tool, args);
    await until(() => b.asked.length);
    jump(b, 60001);
    b.ctx.zbConfirmAnswer(openQuestion(b), true);
    assert.strictEqual((await p).ok, false, tool);
    assert.ok(!b.calls.slice(before).some((c) => c[0] === ran), `${tool} did nothing`);
    assert.strictEqual((await b.call("tabs_list", {})).ok, true);
    assert.ok(b.calls.some((c) => c[0] === "windows.remove"), "the window is closed");
  }
});

test("ZB-12: every tool that can ask gives the host time for it", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(EXT, "..", "schema", "tools.json"), "utf8"));
  const silent = ["tabs_list", "tab_switch", "tab_close", "upload_chunk"];
  for (const [name, t] of Object.entries(schema.tools)) assert.strictEqual(!!t["x-confirm"], !silent.includes(name), name);
});

test("ZB-11: a tab you handed over is taken back after 8 hours, session or not, and so is a tab opened from it", async () => {
  const b = load({ page: everyOp });
  await b.click(3);
  jump(b, 5 * HOUR);
  assert.ok((await b.call("tab_open", { url: "https://github.com/more" })).result.armed);
  assert.strictEqual(b.armed().size, 2);
  jump(b, 3 * HOUR + 1000);
  assert.strictEqual((await b.call("read_page", { tabId: 3 })).error.code, "NOT_ARMED");
  assert.strictEqual((await b.call("read_page", { tabId: 50 })).error.code, "NOT_ARMED", "opening a tab doesn't start a new 8 hours");
  assert.strictEqual(b.armed().size, 0);
  assert.ok(b.calls.some((c) => c[0] === "permissions.remove"));
  await b.click(3);
  assert.ok((await b.call("read_page", { tabId: 3 })).ok, "handing it over again starts a new 8 hours");
});

// ------------------------------------------------------------ ZB-09: no yes/no answers about values Claude isn't shown
test("ZB-09: reload can't be used to guess a token in a tab's URL", async () => {
  const b = load({ page: everyOp });
  b.tabs[3].url = "https://github.com/x?token=s3cretvalue&tab=code";
  await b.click(3);
  for (const g of ["*token=s*", "*token=s3cretvalue*", "*s3cret*"]) assert.deepStrictEqual((await b.call("reload", { urlPattern: g })).result.reloaded, [], g);
  assert.deepStrictEqual((await b.call("reload", { urlPattern: "*token=REDACTED*" })).result.reloaded, [3]);
  assert.deepStrictEqual((await b.call("reload", { urlPattern: "https://github.com/*" })).result.reloaded, [3]);
});

test("ZB-09: every tool that takes a selector refuses to test hidden values, before touching the page", async () => {
  const b = load({ page: everyOp });
  await b.click(3);
  const s = '[\\76 alue^="a"]', at = b.calls.length;
  const uploads = ["a".repeat(32)];
  const byTool = { click: { selector: s }, type: { selector: s, text: "x" }, scroll: { selector: s }, hover: { selector: s }, key: { selector: s, keys: "a" },
    form_input: { selector: s, value: "x" }, wait_for: { selector: s }, file_upload: { selector: s, uploads }, inject_css: { css: '[value^="a"]{color:red}' } };
  for (const [tool, args] of Object.entries(byTool)) assert.strictEqual((await b.call(tool, { tabId: 3, ...args })).error.code, "REFUSED", tool);
  for (const d of [{ from: { selector: s }, to: { x: 1, y: 1 } }, { from: { x: 1, y: 1 }, to: { selector: s } }]) assert.strictEqual((await b.call("drag", { tabId: 3, ...d })).error.code, "REFUSED");
  assert.ok(!b.calls.slice(at).some((c) => (c[0] === "exec" && c[2] !== "zbShow") || c[0] === "insertCSS"), "at most the glow was drawn");
  const schema = JSON.parse(fs.readFileSync(path.join(EXT, "..", "schema", "tools.json"), "utf8"));
  const takes = Object.entries(schema.tools).filter(([, t]) => JSON.stringify(t.args).includes('"selector"')).map(([n]) => n);
  assert.deepStrictEqual(takes.filter((n) => n !== "drag" && !byTool[n]), [], "no tool with a selector is missing here");
});
