"use strict";
// The window zenbridge opens to ask you before an upload, before Claude moves between public sites and
// local addresses (ZB-7, ZB-8), opens a site it hasn't used, or could carry data from one site into another
// (finding 1). Only a real (trusted) pointer click here answers yes: Enter or Space on a
// focused Allow doesn't (ZB-14), and focus starts on "Don't allow". Allow wakes up a second after the window gets
// focus, so a click or key press meant for another window can't say yes by accident. Closing the window says no.
const id = location.hash.slice(1);
const $ = (x) => document.getElementById(x);
let bg = null;
function reply(allow) {
  if (bg) bg.zbConfirmAnswer(id, allow);
  window.close();
}
function line(text, cls) {
  const p = document.createElement("p");
  p.textContent = text;
  if (cls) p.className = cls;
  $("body").appendChild(p);
}
const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

// Text from Claude or an address, exactly as it is, in a box that scrolls on its own (ZB-07). Characters you couldn't see,
// or that would reorder the text, are spelled out (\\u202e).
function box(text) {
  const p = document.createElement("pre");
  p.className = "box";
  p.textContent = String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff]|[\u{e0000}-\u{e0fff}]/gu,
    (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, "0")}`);
  $("body").appendChild(p);
}
function names(list, more) {
  const ul = document.createElement("ul");
  for (const x of more > 0 ? [...list, `and ${more} more`] : list) {
    const li = document.createElement("li");
    li.textContent = String(x);
    ul.appendChild(li);
  }
  $("body").appendChild(ul);
}

// The sites Claude read that the new action could carry data from.
function sources(d, intro) {
  const from = Array.isArray(d.from) ? d.from.filter((x) => typeof x === "string") : [];
  if (d.full) line("Claude has read more sites than zenbridge can keep track of, so it asks every time.");
  if (!from.length) return;
  line(intro);
  names(from, d.more);
}

// Sites whose frames a screenshot would show (ZB-05).
function frames(d) {
  if (!Array.isArray(d.frames) || !d.frames.length) return;
  line("This page shows frames from other sites, and Claude would see them:");
  names(d.frames, d.moreFrames);
  if (d.localFrames) line("At least one is a local address: it reaches services on your computer or network.");
}

// Order (ZB-07): the site on its own, then the warnings, then the long part (the address, or what Claude would enter).
function render(d) {
  if (!d) {
    $("title").textContent = "This question has expired";
    $("allow").hidden = true;
    $("deny").textContent = "Close";
    return;
  }
  if (d.kind === "upload") {
    $("title").textContent = "Let Claude upload files?";
    line(String(d.origin), "site");
    const list = document.createElement("ul");
    for (const f of d.files) {
      const li = document.createElement("li");
      // The folder too (ZB-14), so a harmless-looking name from an unexpected place stands out.
      const folder = typeof f.folder === "string" && f.folder ? f.folder.replace(/\/+$/, "") : "(unknown folder)";
      // Finding 4: what the file really is (from its first bytes) and when it last changed, so a key file renamed
      // meeting-notes.txt, or a copy made a minute ago, stands out.
      const when = Number.isInteger(f.modified) && f.modified > 0
        ? `changed ${new Date(f.modified * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
      const what = typeof f.detected === "string" && f.detected ? f.detected : "";
      li.textContent = `${folder}/${f.name} (${[size(f.bytes), what, when].filter(Boolean).join(", ")})`;
      list.appendChild(li);
    }
    $("body").appendChild(list);
    if (d.newSite) line("Claude's tab is on this site, which you haven't handed it or allowed since it was turned on.");
    if (d.cross) {
      line(d.local ? "This is a local address: it reaches services on your computer or network."
        : "Claude has worked on local addresses since it was turned on, and this is a public site.");
    }
    line("Claude chose these files. If you didn't ask for this upload, the page may be trying to get them.");
    $("allow").textContent = "Upload";
  } else if (d.kind === "site") {
    // Finding 1: the whole address, query included, so you can see what would be sent in it (at the end, in a box).
    $("title").textContent = d.here ? "Let Claude use this page?" : d.local ? "Let Claude open a local address?" : "Let Claude open this page?";
    line(String(d.origin), "site");
    if (d.newSite) line(d.here ? "Claude's tab is on this site, which you haven't handed it or allowed since it was turned on."
      : "Claude hasn't used this site since it was turned on.");
    if (d.crossing) {
      line(d.local ? "This is a local address: it reaches services on your computer or network."
        : "Claude has worked on local addresses since it was turned on, and this is a public site.");
    }
    if (d.unresolved) line("Address not checked yet: zenbridge looks up where this name points only after you allow it, and asks again if that is a local address.");
    if (d.longQuery) line("The address carries a lot of extra text after the ? or #. That is a common way to send data to a site.");
    sources(d, d.here ? "What Claude does here could include what it read on:" : "The text in this address could include what Claude read on:");
    $("allow").textContent = d.here ? "Allow" : "Open";
  } else if (d.kind === "reload") {
    $("title").textContent = "Let Claude reload these tabs?";
    line(String(d.origin), "site");
    if (d.sites.length > 1) { line("It would reload tabs on all of these sites:"); names(d.sites.map((s) => s.origin), d.more); }
    if (d.sites.some((s) => s.newSite)) line("You haven't handed Claude every site here, or allowed it, since it was turned on.");
    if (d.sites.some((s) => s.cross && s.local)) line("At least one is a local address: it reaches services on your computer or network.");
    if (d.sites.some((s) => s.cross && !s.local)) line("Claude has worked on local addresses since it was turned on, and at least one of these is a public site.");
    $("allow").textContent = "Reload";
  } else if (d.kind === "history") {
    // Finding 6: Claude has been on both public sites and local addresses, and history could cross between them.
    $("title").textContent = d.direction === "forward" ? "Let Claude go forward in this tab?" : "Let Claude go back in this tab?";
    line(String(d.origin), "site");
    line("Claude has worked on both public sites and local addresses since it was turned on, and this tab's history could take it from one to the other. If it lands across that line, zenbridge asks again.");
    $("allow").textContent = "Allow";
  } else if (d.kind === "frames") {
    $("title").textContent = "Let Claude take this screenshot?";
    line(String(d.origin), "site");
    $("allow").textContent = "Allow";
  } else if (d.kind === "send") {
    $("title").textContent = d.tool === "click" ? "Let Claude click on this site?"
      : ["type", "form_input", "key"].includes(d.tool) ? "Let Claude enter data on this site?" : "Let Claude act on this site?";
    line(String(d.origin), "site");
    sources(d, "Claude has read these other sites since it was turned on. What it types or submits here could include what it read there:");
    $("allow").textContent = "Allow";
  } else {
    $("title").textContent = d.local ? "Let Claude open a local address?" : "Let Claude go to a public site?";
    line(d.origin, "site");
    if (d.local) {
      line(d.seenPublic
        ? "Claude has read public websites since it was turned on. Local addresses reach services on your computer, and a website could try to get Claude to copy what's there out to it."
        : "Local addresses reach services on your computer, and you haven't handed Claude a local tab yourself.");
    } else {
      line("Claude has worked on local addresses since it was turned on. A public site could receive what it read there.");
    }
    if (d.newSite) line("Claude hasn't used this site since it was turned on.");
    sources(d, "What Claude does here could include what it read on:");
    $("allow").textContent = "Allow";
  }
  frames(d);
  line("Allow only if you asked Claude to do this.");
  if (d.kind === "site") box(d.url || d.origin);
  if (typeof d.text === "string") {
    line("What Claude would enter (once you allow this pair of sites, it isn't asked about again until Claude is turned off):");
    box(d.text);
  }
  $("deny").focus();
  window.addEventListener("focus", arm);
  window.addEventListener("blur", sleep);
  if (document.hasFocus()) arm();
}

// Allow wakes up a second after this window has focus, and goes back to sleep when it loses it (ZB-07), so a click meant
// for another window can't land on it.
let waking = 0;
function sleep() {
  clearTimeout(waking);
  $("allow").disabled = true;
}
function arm() {
  sleep();
  waking = setTimeout(() => { $("allow").disabled = false; $("allow").tabIndex = -1; }, 1000);
}

// A pointer click: a real mouse, pen or touch press has a click count (detail) or a pointerType. A click
// made by pressing Enter or Space has neither, and is ignored.
const pointerClick = (e) => e.isTrusted && (e.detail > 0 || (typeof e.pointerType === "string" && e.pointerType !== ""));
$("allow").addEventListener("click", (e) => { if (pointerClick(e) && !$("allow").disabled) reply(true); });
// Keys never say yes: keep keyboard focus off Allow.
$("allow").addEventListener("focus", () => $("deny").focus());
$("deny").addEventListener("click", () => reply(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") reply(false); });
browser.runtime.getBackgroundPage().then((page) => {
  bg = page;
  const raw = /^[0-9a-f]{32}$/.test(id) ? bg.zbConfirmDetails(id) : null;
  render(raw ? JSON.parse(raw) : null);
}, () => render(null));
