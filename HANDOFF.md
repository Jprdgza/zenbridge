# Handoff: security assessment fixes (2026-12)

Branch `security/assessment-2026-12`, based on 1.5.4 (`4c0d55e`). One commit per finding. Nothing is pushed,
tagged, released or version-bumped: `manifest.json` stays at 1.5.4 and `CHANGELOG.md` has an unreleased
`## [1.5.5]` section, so merging this branch alone does not trigger `release.yml`.

Run everything from the repo root:

```bash
python3 -m unittest discover -s tests
(cd tests/js && node --test)
```

## 1. Cross-site data movement without confirmation (Medium)

**Changed**
- `extension/background.js`
  - New `sites` state (`seen`, `approved`, `read`, `sends`), cleared when Claude is turned off.
  - `checkDestination()` replaces the plain crossing check in `tab_open` and `navigate`. It opens one Allow
    window (`kind: "site"`, showing the whole URL) when any of these hold:
    - the origin is new to Claude this session (not read, acted on or handed over by your click);
    - the move crosses between public and local (ZB-8);
    - in go-anywhere mode, the query plus fragment is longer than 200 characters (asks every time);
    - the URL has a query or fragment and Claude has read other sites, which haven't been allowed to send
      here (data could ride in the URL).
  - `checkSend()` is the send gate. Before `type`, `form_input`, `key` or `click`, if Claude has read any
    other origin that isn't yet allowed to send to this one, it asks (`kind: "send"`, once per
    (source, target) pair). After the answer it re-checks that the tab is still on the same origin.
- Two deliberate departures from the assessment's wording, both stricter:
  - Every `key` and every `click` is gated, not only Enter and submit buttons, because `key` can type
    characters and a script-handled button can send data as well as a submit button.
  - The gate fires once Claude has read any other origin, not only after two.
  - Each pair asks only once, so the extra prompts are few.
- `extension/logic.js`: `ZB_LONG_QUERY`, `zbUrlExtraLength`, `zbSendKey`, `zbSendSources`.
- `extension/pages/confirm.js`: rendering for `site` and `send`. Same window, trusted pointer click only, 1 s
  delay, 60 s timeout.
- `schema/tools.json` (+ regenerated `extension/schema.js`):
  - `x-annotations` on every public tool;
  - `x-confirm` on every tool that can open an Allow window (everything that reaches a page, plus `reload`),
    so the host and MCP server wait for the answer;
  - descriptions say when tools ask.
  - This also fixes an existing bug: a crossing question during `click`, `read_page` and similar tools
    could outlast the host's 15 s timeout.
- `common/zbcore.py`: `timeout_for` adds the confirm time to `screenshot` too.
- `server/zenbridge_mcp.py`: `tool_definitions()` emits `annotations`.
- `README.md` (settings table: Go anywhere lets any page Claude reads try to send data anywhere; Using it;
  Security notes), `docs/amo-listing.md`, `CHANGELOG.md`.

**Tests**
- `tests/js/background.test.js`, "finding 1:" tests:
  - a go-anywhere `tab_open` or `navigate` to a new origin asks with the full URL, and is refused when denied;
  - an allowed origin isn't asked again, and handed-over origins never ask;
  - a long query is refused unless allowed, and asks every time;
  - reading tab A, then `type`, `form_input`, `key` or `click` in tab B asks, nothing reaches B when denied,
    and each pair asks once;
  - a URL with a query after reading another site asks;
  - a tab that moves while the window is open gets nothing.
- `tests/js/confirm.test.js`: the site window shows the whole URL and its reasons; the send window names the
  sites.
- `tests/js/logic.test.js`: the helpers.
- `tests/test_mcp.py`:
  - `test_tools_list_annotations`: `tools/list` has annotations for every tool;
  - `test_tools_that_can_ask_wait_for_the_answer`.
- `tests/test_log.py`: confirm timeouts.

**Left**
- Annotations are hints. Claude Code may or may not prompt on them; the Allow windows are the real control.

**Verify by hand**
1. Turn on Go anywhere, turn Claude on, and hand Claude two sites.
2. Ask Claude to read one site, then type into a search box on the other. A "Let Claude enter data on this
   site?" window lists the first site.
3. Ask Claude to open `https://example.org/?q=test`. A "Let Claude open this page?" window shows the whole URL.

## 2. `tabs_list` bypasses the public/local crossing check (Low)

**Changed**
- `extension/background.js` `tabs_list`:
  - every in-scope tab gets a `zone` (`local` / `public`);
  - when Claude has touched the other zone and the tab's crossing key isn't in `crossing.approved`, `title`
    and `url` come back empty;
  - out-of-scope tabs don't get a zone, so their zone isn't leaked either.
- `zbRedactUrl` is applied to URLs from:
  - `tabs_list` and `navigate` (both the new URL and history);
  - `read_page`: page URL and link hrefs;
  - `read_tree`: page URL, and `href="..."` inside the tree text (new `redactHrefs`).
- `tab_open` returns no URL, so it needed no change.
- `schema/tools.json`: optional `zone` on `tabs_list` items; the description explains the hiding.
- `README.md` Privacy, `CHANGELOG.md`.

**Tests** (`tests/js/background.test.js`, "finding 2:")
- after reading a public tab, the local tab (a Jupyter `?token=` URL) shows `title: ""`, `url: ""` and
  `zone: "local"`, and shows again once allowed;
- the same in the public direction;
- `token=` comes back `REDACTED` from `tabs_list`, `read_page` (url and links), `read_tree` (url and tree
  hrefs) and `navigate`.

**Left**
- `click`/`hover` results include element text, not URLs, so they are unchanged.

**Verify by hand**
1. Hand Claude a `localhost` tab and a public one.
2. Have Claude read the public page.
3. Ask for `tabs_list`: the local tab shows only `"zone": "local"`.

## 3. Sensitive-field rule misses common fields (Low)

**Changed**
- One rule, `zbSensitiveRule(tag, type, autocomplete, label)`, between `// >>> zenbridge sensitive-field rule`
  markers. It is kept word for word in `extension/logic.js` (behind `zbIsSensitiveField`), in `zbType` and in
  `zbPage` (`extension/actions.js`).
- `label` comes from `zbFieldLabel(el)`, which is kept identical in `zbFieldInfo`, `zbType` and `zbPage`. It
  joins name, id, aria-label, aria-labelledby text, `<label>` text, placeholder and title.
- The rule splits camelCase and matches, among others:
  - card and payment: `cc[_-]?(num|exp|csc)`, `ccnum`, `card` (as a word, or card number/holder/code/exp),
    expiry/expiration date, cvc/cvv/csc;
  - PINs and banking: `pin` (as a word), iban, routing, acct/account number;
  - recovery: recovery code/key/phrase, backup code, seed phrase;
  - 2FA: 2fa/mfa/totp/otp;
  - keys and IDs: API key, secret, token, ssn, social security.
- Word boundaries keep "spinner", "shipping", "pinned", "discard", "footprint" and "social media handle" out.
  This is narrower than the bare `pin`/`card`/`recovery`/`social` words in the assessment, which would have
  blocked ordinary fields.
- `zbSecretValue`, also in marker blocks and identical in `logic.js` and `zbPage`: `valueOf` in `read_tree`
  returns nothing for a value that looks like a token, whatever the field.
- `zbFieldInfo` now returns `label` (was `nameAndId`); `background.js` passes it to `zbIsSensitiveField`.
  Refusal messages list the new kinds.
- `README.md` and `docs/amo-listing.md` now say "best effort, by field type, name and label".

**Tests**
- `tests/js/logic.test.js`:
  - "finding 3: the injected copies … match exactly" extracts the marker blocks and compares them;
  - a table of sensitive and ordinary names and labels.
- `tests/browser/fields.html`, run by `tests/browser/run_overlay.py` in headless Zen:
  - real fields labelled only by `<label>`, `aria-label`, `aria-labelledby` or placeholder are refused by
    `type`, `form_input` and `key`;
  - `read_tree` never shows their values, or a token-like value in an ordinary field;
  - email, search and name still work.

**Left**
- A field with no type, name or label hints (a bare `<input>` next to the word "PIN" in a `<div>`) can't be
  recognised. The docs say so.

**Verify by hand**

```bash
python3 tests/browser/run_overlay.py
```

Expect `ALLPASS` for `fields.html`.

## 4. Upload restrictions defeated by staging (Low)

**Changed** (`server/zenbridge_mcp.py`)
- `read_upload`:
  - refuses `st_nlink > 1` (checked on the opened file descriptor);
  - refuses files whose newest of mtime, ctime and birthtime is less than 10 minutes old
    (`UPLOAD_FRESH_SECONDS`), or in the future, unless the file is under a folder listed in
    `ZENBRIDGE_UPLOAD_DIRS`. ctime counts, so a rename or link into `~/Downloads` resets the clock. The error
    explains why and how to get around it;
  - also refuses contents that are a private key (PEM, OpenSSH, PuTTY), whatever the name;
  - returns `(name, data, meta)`.
- `_roots()` remembers which roots came from `ZENBRIDGE_UPLOAD_DIRS`.
- `detect_type()` names the type from the first bytes.
- `upload_chunk` carries `modified` (Unix seconds) and `detected`. Both are required in `schema/tools.json`,
  and the JS validator cases in `tests/test_schema.py` and `tests/js/cases.json` are updated.
- `extension/background.js` keeps them consistent across pieces and passes them to the Allow window only.
  The page still gets only name, MIME type and data.
- `extension/pages/confirm.js` shows `~/Downloads/meeting-notes.txt (400 bytes, SQLite database, changed
  …)`.
- `README.md`: the Allow click is the real control; the new rules. `CHANGELOG.md`.

**Tests**
- `tests/test_mcp.py`:
  - `test_hard_linked_files_refused`;
  - `test_fresh_files_in_default_folders_wait_ten_minutes` (also checks that 10 minutes later it's fine, and
    that future times count as new);
  - `test_fresh_files_in_listed_folders_are_fine`;
  - `test_private_key_contents_refused_whatever_the_name`;
  - `test_detect_type`;
  - `test_chunks_carry_modified_time_and_detected_type`.
- `tests/js/confirm.test.js`: the window renders type and time.
- `tests/js/background.test.js`: the prompt gets `modified` and `detected`, the page doesn't.

**Left**
- A file staged more than 10 minutes before the upload still passes the folder rules. The Allow window
  (folder, type, time) is the control for that.
- Someone running code as you could also `touch -t` a file's mtime, but not its ctime.

**Verify by hand**
1. `cp ~/.zshrc ~/Downloads/notes.txt`.
2. Ask Claude to upload it. It is refused with "last 10 minutes".
3. `ln ~/Downloads/old.pdf ~/Downloads/x.pdf`, then upload either one: refused with "hard links".

## 5. Page text outside the untrusted markers (Low)

**Changed**
- `server/zenbridge_mcp.py`:
  - `UNTRUSTED_RESULTS` is gone. `_untrusted()` wraps every successful result, all tools including
    `key`, `form_input`, `scroll`, `wait_for` and `file_upload`, plus the screenshot metadata;
  - every error message is wrapped as `CODE: [untrusted page content <nonce>]"…"[/…]`, JSON-escaped so it
    is ASCII;
  - each response gets a fresh nonce.
- `extension/actions.js`: tag names are normalised to `/^[a-z][a-z0-9]{0,15}$/`, otherwise
  `custom-element`. This applies to:
  - `zbClick`'s result;
  - `zbType`'s result and its "focused element (…)" error;
  - the overlay's "a <tag> element is on top" reason (`o.covered`);
  - `zbPage`'s `tagOf`, used by hover, drag, key and form_input.
- `extension/background.js`:
  - `tagName()` applies the same rule again to every `tag` in results (defence in depth);
  - the cue refusal keeps the hyphen, so the reason reads "custom-element".
- `README.md` Security notes, `CHANGELOG.md`.

**Tests**
- `tests/test_mcp.py` `test_every_result_and_error_is_wrapped`.
- `tests/js/background.test.js`, "finding 5:":
  - `ignore-previous-instructions` never comes back from click, type, hover, drag, key or form_input;
  - a static check on `actions.js`.
- `tests/js/overlay.test.js`: a custom element over the overlay is reported as `custom-element`.

**Left**
- Element text (`text` in click results, names in `find`) is page content by nature. It is inside the markers.

**Verify by hand**
1. Open a page with `<ignore-me-claude style="position:fixed;inset:0">`.
2. Ask Claude to click there. The REFUSED error says "a custom-element element is on top", inside markers.

## 6. History, reload, redirects reach local addresses without asking (Low)

**Changed** (`extension/background.js`)
- `navigate` with `history`:
  - once `crossing.touched` has both zones, asks first (`kind: "history"`), approved once per tab per
    session;
  - after landing, if the origin changed, runs `checkCrossing` on the landed origin. If that is refused, it
    steps the other way through history and returns REFUSED.
- `reload` runs `checkCrossing` for every matching tab before reloading any. One "no" means nothing is
  reloaded.
- The `onBeforeRequest` listener for `main_frame` in armed tabs is now blocking. It cancels the request when
  `zbCrossingNeedsOk(origin, zone, crossing)` holds. The zone is taken from the name or IP literal
  (`isLocal`) or from a cached DNS answer (`zoneByCache`). This catches redirects, link clicks and
  history/reload loads before anything is sent.
- `tab_open` and `navigate` approve before loading, so their loads pass. The `onHeadersReceived` rebinding
  check stays for names whose DNS isn't cached yet.
- `extension/pages/confirm.js` renders `history`.
- `README.md`, `extension/manifest.README.md` and `docs/amo-listing.md` document the extra use of
  `webRequestBlocking`. `CHANGELOG.md`.

**Tests** (`tests/js/background.test.js`, "finding 6:")
- history back into a local page after public work asks; denying steps back;
- with both zones touched, history asks first and nothing moves on no;
- reloading a local tab after public work asks, and a no reloads nothing;
- main-frame loads to 192.168.x, localhost, `.local`, `[::1]`, 10.x and a cached-local DNS name are
  cancelled; public→public and unarmed tabs are not; once allowed, the load goes through.

**Left**
- Pages restored from the back/forward cache fire no network request. The after-landing check covers those.
- A user browsing by hand in an armed tab is subject to the same block. README says to take the tab back first.

**Verify by hand**
1. Hand Claude a public tab and have it read the page.
2. In that tab's console run `location = "http://192.168.1.1/"`. The load is cancelled (network error page).

## 7. Outdated build toolchain in the signing job (Low)

**Changed**
- `package.json` / `package-lock.json`: `web-ext` is pinned exactly to `10.9.0` (was `8.10.0`), installed
  with `npm install --save-exact --ignore-scripts`.
  - `npm audit --package-lock-only` now reports 3 moderate advisories, none high or critical. They come from
    `minimatch` under `multimatch` (GHSA-c859-jr93-m5j4, about `minimatch.escape()`, which web-ext doesn't
    rely on for anything untrusted).
- New lint warning fixed: `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`.
  `browser_specific_settings.gecko_android.strict_min_version` is now `142.0`; desktop stays `140.0`.
  Documented in `extension/manifest.README.md`.
  - `web-ext lint --warnings-as-errors`: 0 errors, 0 warnings, 0 notices.
- `.github/workflows/ci.yml`: new step `npm audit --package-lock-only --audit-level=high` in the `lint`
  job. `release.yml` runs CI first (`uses: ./.github/workflows/ci.yml`), so a high advisory blocks a
  release.
- `web-ext lint` already ran only in CI's `lint` job, which has no secrets. The signing job only runs
  `web-ext build`/`sign`, which need the keys, so nothing moved. A test now pins that down.
- `--ignore-scripts` and the SHA pins are unchanged.
- `docs/releasing.md`, `CHANGELOG.md`.

**Tests** (`tests/test_workflows.py`)
- `test_ci_audits_the_build_tools`;
- `test_lint_never_runs_next_to_the_signing_keys`;
- `test_web_ext_is_new_enough`;
- the existing exact-pin and lockfile checks pass with 10.9.0.

**Left**
- The 3 moderate advisories. Dependabot (npm, weekly) will propose the fix when web-ext ships one. Review
  it, since it runs next to the key.

**Verify by hand**

```bash
npm ci --ignore-scripts && npm audit --package-lock-only --audit-level=high && npm run lint
```

## 8. Info items

**Changed**
- `tab_switch` (`extension/background.js`): `windows.update({focused: true})` is removed. The tab only
  becomes active within its window. The screenshot timeout hint now says to ask the user to bring the window
  forward. README Security notes.
- `release.yml`:
  - "Create GitHub release" gets `FILE` and `VERSION` through `env:` and uses them quoted; nothing from
    `${{ steps.* }}` is pasted into a script;
  - `CHANGELOG.md` line 3 no longer claims every release is signed.
- `install.sh`:
  - `$PYTHON` and `$ROOT` must match `^[A-Za-z0-9/._ @+-]+$` and contain no newline. `@` and `+` are added
    to the assessment's set because Homebrew Python paths contain them (`/opt/homebrew/opt/python@3.13/...`);
  - the native manifest is written with Python `json.dump` (atomic, `0644`);
  - the interpreter is pinned in a generated, untracked `host/launcher.local.sh` (shlex-quoted, atomic), and
    the manifest points there. `host/launcher.sh` is now a template that is never edited;
  - `uninstall.sh` removes the generated launcher; `.gitignore` lists it.
- `zbIsLocalAddress` (`extension/logic.js`): `2002::/16` is judged by its embedded IPv4, and
  `64:ff9b:1::/48` (local-use NAT64) is local. Cases are in `tests/js/cases.json` under a new
  `localAddresses` key; `test_schema.py` compares only `valid`/`invalid`, so it is unaffected.
- README: pages can detect the overlay and behave differently while Claude acts.

**Tests**
- `tests/js/background.test.js` "finding 8: tab_switch …": no `windows.update` with `focused`.
- `tests/test_workflows.py`:
  - `test_no_expressions_pasted_into_scripts`, with a parser self-test;
  - also covers `${{ needs.` and `${{ github.event`.
- `tests/test_install.py`:
  - `test_generated_launcher_and_json_manifest`: the template is unchanged, the generated launcher runs, the
    manifests are valid JSON pointing at it, and uninstall removes it;
  - `test_unsafe_python_or_root_paths_refused`: quotes, `$(...)`, backticks, a newline, and a folder named
    `zen'bridge`.
- `tests/js/logic.test.js` "finding 8: 6to4 …".

**Left / for existing installs**
- Checkouts installed with an older `install.sh` have a modified `host/launcher.sh`. After pulling, run
  `git checkout host/launcher.sh && ./install.sh` so the manifest points at `launcher.local.sh`.

# Summary

All eight findings are fixed on `security/assessment-2026-12`, one commit each (see `git log 4c0d55e..`).
Nothing is pushed, tagged or released.

Verified locally on macOS, Python 3 (Homebrew), Node 22, headless Zen:
- Python unit tests: all pass. 6 workflow tests need `.github/workflows` and run in this repo.
- JS tests (`tests/js`): all pass.
- `python3 tests/browser/run_overlay.py`: `overlay.html`, `frames.html` and `fields.html` all `ALLPASS`.
- `npm audit --package-lock-only --audit-level=high`: exit 0 (3 moderate left, see finding 7).
- `web-ext lint --warnings-as-errors` with web-ext 10.9.0: 0 errors, 0 warnings, 0 notices.

## Commands to verify

```bash
git log --oneline 4c0d55e..
python3 -m unittest discover -s tests
(cd tests/js && node --test)
python3 tests/browser/run_overlay.py          # needs Zen (or pass a Firefox path)
npm ci --ignore-scripts && npm audit --package-lock-only --audit-level=high && npm run lint
```

## Before releasing (owner's call)

- Version: `extension/manifest.json` and `server/zenbridge_mcp.py` serverInfo are still `1.5.4`.
  `CHANGELOG.md` has `## [1.5.5] - Unreleased`: set the date and bump both files when you decide to
  release. `release.yml` requires the tag, manifest and changelog to match.
- New behavior users will notice:
  - more Allow windows: new sites, data between sites, history after mixed work;
  - fresh files in `~/Downloads` wait 10 minutes.
  - Consider calling this out in the AMO release notes.
- The private repo (`~/Zen/zenbridge`) has not been updated. These changes still need mirroring there
  (extension ID differs).

## GitHub and AMO settings only the owner can check

Please confirm in the web UI (I did not and cannot change them):
1. **Required reviewers on the `release` environment.** Settings → Environments → `release` → Required
   reviewers includes you. Deployment branches and tags: `v*` tags only.
2. **`v*` tag ruleset.** Settings → Rules → Rulesets: a tag ruleset targeting `v*` that restricts
   creation, update and deletion to you and blocks force pushes.
3. **2FA** on the GitHub account and on the addons.mozilla.org (Mozilla) account.
4. Optional: rotate the AMO API key if it was ever used outside the `release` environment's secrets.
