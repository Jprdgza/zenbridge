"use strict";
// ZB-14: the Allow window answers yes only to a real pointer click on an enabled Allow, never to Enter or
// Space, and keyboard focus stays on "Don't allow". Runs the real pages/confirm.js against a small fake page.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const vm = require("node:vm");
const fs = require("node:fs");
const SRC = fs.readFileSync(path.join(__dirname, "..", "..", "extension", "pages", "confirm.js"), "utf8");
const ID = "a".repeat(32);

async function open(details, opts = {}) {
  const els = {};
  let focused = null;
  const el = (id) => els[id] || (els[id] = {
    id, hidden: false, disabled: id === "allow", textContent: "", tabIndex: id === "allow" ? -1 : 0, children: [], on: {},
    addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); },
    appendChild(c) { this.children.push(c); return c; },
    focus() { const was = focused; focused = this; if (was !== this) for (const f of this.on.focus || []) f({}); },
  });
  const timers = [];
  const answers = [];
  let closed = false;
  const docOn = {}, winOn = {};
  let focusedWindow = opts.focused !== false;
  const ctx = vm.createContext({
    location: { hash: `#${ID}` },
    document: { getElementById: el, createElement: (t) => ({ tagName: t, textContent: "", className: "", children: [], appendChild(c) { this.children.push(c); } }),
      hasFocus: () => focusedWindow, addEventListener: (t, f) => { docOn[t] = f; } },
    window: { close: () => { closed = true; }, addEventListener: (t, f) => { winOn[t] = f; } },
    setTimeout: (f) => { timers.push(f); return timers.length; },
    clearTimeout: (n) => { if (n) timers[n - 1] = () => {}; },
    browser: { runtime: { getBackgroundPage: async () => ({
      zbConfirmDetails: (id) => (id === ID ? JSON.stringify(details) : null),
      zbConfirmAnswer: (id, allow) => answers.push([id, allow]),
    }) } },
  });
  vm.runInContext(SRC, ctx);
  await new Promise((r) => setImmediate(r));
  const click = (id, ev) => { for (const f of el(id).on.click || []) f({ isTrusted: true, detail: 0, pointerType: "", ...ev }); };
  return { el, answers, timers, click, focused: () => focused, closed: () => closed, key: (k) => docOn.keydown({ key: k }),
    window: (t) => { focusedWindow = t === "focus"; winOn[t]({}); } };
}
const upload = { kind: "upload", origin: "https://site.example", files: [{ name: "report.pdf", folder: "~/Downloads/work", bytes: 2048 }] };
const stamped = { kind: "upload", origin: "https://site.example",
  files: [{ name: "meeting-notes.txt", folder: "~/Downloads", bytes: 400, modified: 1764900000, detected: "SQLite database" }] };

test("ZB-14: focus starts on Don't allow, and Allow can't take keyboard focus", async () => {
  const w = await open(upload);
  assert.strictEqual(w.focused().id, "deny");
  w.timers.forEach((f) => f());
  assert.strictEqual(w.el("allow").disabled, false);
  assert.strictEqual(w.el("allow").tabIndex, -1);
  w.el("allow").focus();
  assert.strictEqual(w.focused().id, "deny", "focus is sent back");
});

test("ZB-14: Enter or Space on Allow (a click with no pointer) does not say yes", async () => {
  const w = await open(upload);
  w.timers.forEach((f) => f());
  w.click("allow", { detail: 0, pointerType: "" });   // keyboard activation
  w.click("allow", { detail: 0 });                    // older engines: no pointerType at all
  assert.deepStrictEqual(w.answers, []);
  assert.strictEqual(w.closed(), false);
});

test("ZB-14: a script's click or a click before Allow wakes up does not say yes; a real pointer click does", async () => {
  const w = await open(upload);
  w.click("allow", { detail: 1, pointerType: "mouse" });  // still disabled (first second)
  w.timers.forEach((f) => f());
  w.click("allow", { isTrusted: false, detail: 1, pointerType: "mouse" });
  assert.deepStrictEqual(w.answers, []);
  w.click("allow", { detail: 1, pointerType: "mouse" });
  assert.deepStrictEqual(w.answers, [[ID, true]]);
  const t = await open(upload);
  t.timers.forEach((f) => f());
  t.click("allow", { detail: 0, pointerType: "touch" });  // touch/pen taps report a pointerType
  assert.deepStrictEqual(t.answers, [[ID, true]]);
});

test("ZB-14: Escape and Don't allow say no", async () => {
  const w = await open(upload);
  w.key("Escape");
  assert.deepStrictEqual(w.answers, [[ID, false]]);
  const d = await open(upload);
  d.click("deny", {});
  assert.deepStrictEqual(d.answers, [[ID, false]]);
});

test("ZB-14: the upload prompt shows each file's folder, not just its name", async () => {
  const w = await open(upload);
  const list = w.el("body").children.find((c) => c.tagName === "ul");
  assert.strictEqual(list.children[0].textContent, "~/Downloads/work/report.pdf (2 KB)");
  const old = await open({ ...upload, files: [{ name: "a.txt", bytes: 3 }] });
  assert.match(old.el("body").children.find((c) => c.tagName === "ul").children[0].textContent, /^\(unknown folder\)\/a\.txt/);
});

const texts = (w) => w.el("body").children.map((c) => (c.tagName === "ul" ? c.children.map((li) => li.textContent).join("|") : c.textContent));

test("finding 1: opening a site shows the whole URL, query included, and why it asks", async () => {
  const url = "https://attacker.example/collect?d=secret-text#more";
  const w = await open({ kind: "site", url, origin: "https://attacker.example", local: false, newSite: true, crossing: false,
    longQuery: true, from: ["https://mail.example"], more: 2 });
  const t = texts(w);
  assert.strictEqual(t[0], "https://attacker.example", "the site first, on its own");
  assert.strictEqual(t.at(-1), url, "the whole address last, after the warnings");
  assert.strictEqual(w.el("body").children.at(-1).className, "box");
  assert.ok(t.some((x) => /hasn't used this site/.test(x)));
  assert.ok(t.some((x) => /extra text after the \? or #/.test(x)));
  assert.ok(t.includes("https://mail.example|and 2 more"));
  assert.strictEqual(w.el("allow").textContent, "Open");
  w.timers.forEach((f) => f());
  w.click("allow", { detail: 0 });  // keys still never say yes
  assert.deepStrictEqual(w.answers, []);
});

test("finding 1: the send question names the site and the sites Claude read", async () => {
  const w = await open({ kind: "send", tool: "type", origin: "https://news.example", from: ["https://github.com"], more: 0 });
  assert.strictEqual(w.el("title").textContent, "Let Claude enter data on this site?");
  const t = texts(w);
  assert.strictEqual(t[0], "https://news.example");
  assert.ok(t.includes("https://github.com"));
  const c = await open({ kind: "send", tool: "click", origin: "https://news.example", from: ["https://github.com"], more: 0 });
  assert.strictEqual(c.el("title").textContent, "Let Claude click on this site?");
});

test("finding 4: the upload prompt shows what each file really is and when it last changed", async () => {
  const w = await open(stamped);
  const li = w.el("body").children.find((c) => c.tagName === "ul").children[0].textContent;
  assert.match(li, /^~\/Downloads\/meeting-notes\.txt \(400 bytes, SQLite database, changed .+2025.*\)$/);
});

test("ZB-07: Allow's one-second delay starts when the window gets focus and starts over when it loses it", async () => {
  const w = await open(upload, { focused: false });
  assert.strictEqual(w.timers.length, 0, "not counting while another window has focus");
  w.window("focus");
  assert.strictEqual(w.timers.length, 1);
  w.window("blur");
  w.timers.forEach((f) => f());
  assert.strictEqual(w.el("allow").disabled, true, "the blurred countdown was dropped");
  w.window("focus");
  w.timers.at(-1)();
  assert.strictEqual(w.el("allow").disabled, false);
  w.window("blur");
  assert.strictEqual(w.el("allow").disabled, true, "and Allow goes back to sleep");
});

test("ZB-07: the send question shows exactly what would be entered, with invisible characters spelled out", async () => {
  for (const [tool, title] of [["type", /enter data/], ["key", /enter data/], ["form_input", /enter data/], ["inject_css", /act on/]]) {
    const w = await open({ kind: "send", tool, origin: "https://news.example", from: ["https://github.com"], more: 0, text: "line 1\n  two\u202e\u200bx" });
    assert.match(w.el("title").textContent, title);
    const box = w.el("body").children.at(-1);
    assert.deepStrictEqual([box.className, box.textContent], ["box", "line 1\n  two\\u202e\\u200bx"], tool);
  }
});

test("ZB-07: a 2,000-character address keeps the site and every warning ahead of it", async () => {
  const url = `https://site.example/${"a".repeat(1979)}`;
  const w = await open({ kind: "site", url, origin: "https://site.example", local: false, newSite: true, crossing: true, longQuery: true, unresolved: true,
    from: ["https://mail.example"], more: 0 });
  const kids = w.el("body").children;
  assert.strictEqual(kids.findIndex((c) => c.textContent.includes("a".repeat(100))), kids.length - 1);
  assert.ok(kids.some((c) => /Allow only if you asked/.test(c.textContent)));
});
