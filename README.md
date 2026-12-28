# zenbridge

[![Install in Zen / Firefox](https://img.shields.io/badge/Install-Zen%20%2F%20Firefox-cba6f7?style=for-the-badge&logo=firefoxbrowser&logoColor=11111b&labelColor=1e1e2e)](https://github.com/Jprdgza/zenbridge/releases/latest)
[![Latest release](https://img.shields.io/github/v/release/Jprdgza/zenbridge?style=for-the-badge&color=cba6f7&labelColor=1e1e2e)](https://github.com/Jprdgza/zenbridge/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/Jprdgza/zenbridge/ci.yml?branch=main&style=for-the-badge&label=tests&labelColor=1e1e2e)](https://github.com/Jprdgza/zenbridge/actions/workflows/ci.yml)

Let [Claude Code](https://claude.com/claude-code) drive your real, logged-in
[Zen Browser](https://zen-browser.app) or Firefox: open tabs, read pages,
click, type, fill forms, drag, upload files, read the console and network log,
restyle pages and take screenshots.

> **Unofficial.** zenbridge is a community project. It is not made by, endorsed
> by or affiliated with Anthropic or the Zen Browser team.

There's no network server. The extension talks to a small Python companion app
over Firefox native messaging, and that app talks to the MCP server over a
same-user unix socket. Everything is Python stdlib and plain JS, with no
dependencies.

```
Claude Code ──stdio──▶ server/zenbridge_mcp.py ──unix socket──▶ host/zenbridge_host.py ──native messaging──▶ extension
```

## What it can do

| Tool | |
|---|---|
| `tabs_list` | Tabs Claude can see, and whether Claude is on |
| `tab_open`, `tab_close`, `tab_switch` | Manage its own tabs |
| `navigate`, `reload` | Go somewhere, back or forward / reload |
| `read_page` | Visible text plus up to 100 links |
| `read_tree` | Accessibility tree with `ref_N` handles for each element |
| `find` | Find elements by description ("search box", "submit button") |
| `screenshot` | Viewport PNG, full-page JPEG, or a zoomed-in region |
| `click` | Left, right or middle; double/triple; with modifier keys |
| `hover`, `drag` | Open hover menus; drag and drop |
| `type`, `key` | Type text; press keys and shortcuts (`cmd+a Backspace`, `Enter`) |
| `form_input` | Set a select, checkbox, radio, text field or rich editor directly |
| `scroll` | The page, or the scrollable box around an element |
| `wait_for` | Wait (up to 10 s) for text or an element to appear or go away |
| `file_upload` | Attach local files to a file input or drop zone |
| `console_messages`, `network_requests` | The tab's console output and requests |
| `resize_window` | Resize the browser window |
| `inject_css` | Restyle a page (hide clutter, change layout); `clear` removes it |

Elements can be targeted by `ref` (from `read_tree` or `find`), CSS selector or
viewport coordinates.

Claude only sees tabs it opened itself and tabs you hand to it. Everything else
in your browser is invisible to it.

What it deliberately can't do: run arbitrary JavaScript, read cookies or
storage, read or fill sensitive fields (passwords, one-time and 2FA codes, card
numbers, expiry and security codes, PINs, bank and account numbers, recovery
codes, API keys, secrets, tokens, SSNs; best effort, recognised by field type,
name and label), upload a file without your OK, upload files from anywhere but
`~/Downloads`, `~/Desktop` and folders you list, or inject CSS that loads
anything (`url()`, `@import`, ...), sets custom properties or puts text in
`content`, since that could leak data.

While Claude works in a tab you'll see a soft purple glow, a "Claude is working
in this tab" label, and a cursor that moves to whatever it clicks, types into
or scrolls (colors from [Catppuccin](https://catppuccin.com)). Its tabs are
kept in a **Claude** tab group. A page can't easily hide that overlay: it is put
back on top right before every action, and Claude won't act where that fails. But
it is drawn inside the page, so between actions a page can still cover it. The
reliable sign is the toolbar button, where pages can't draw: its badge says
**WORK** while Claude is using the tab and for five seconds after.

## Install

Requirements:

- macOS or Linux (Linux passes the tests but is less tried; no Windows yet)
- Zen or Firefox 140+
- Python 3.10+ (the `python3` that ships with macOS is 3.9; `brew install python` works)
- Claude Code

1. **Install the add-on.** Click **Install** at the top of this page to get the
   `.xpi` from the [latest release](https://github.com/Jprdgza/zenbridge/releases/latest),
   then drag it onto `about:addons`. Zen and Firefox only install signed builds;
   the release notes say whether a build is signed. To check that a file really
   was built by this repository's release workflow (1.5.6 and later):

   ```bash
   gh attestation verify zenbridge-*.xpi --repo Jprdgza/zenbridge
   ```

   To build your own instead, sign it as an unlisted add-on with your own
   [AMO API key](https://addons.mozilla.org/developers/addon/api/key/). An add-on ID
   belongs to whoever signs it first, so change `zenbridge@jprdgza.github.io` in
   `extension/manifest.json`, `host/zenbridge_host.py`, `install.sh`, `uninstall.sh`
   and `tests/` first.

   Install the pinned build tool, then type the key and the secret when it waits
   for them (nothing is shown, and neither ends up in your shell history):

   ```bash
   npm ci --ignore-scripts
   ```

   ```bash
   read -rs WEB_EXT_API_KEY
   read -rs WEB_EXT_API_SECRET
   export WEB_EXT_API_KEY WEB_EXT_API_SECRET
   ./node_modules/.bin/web-ext sign --channel=unlisted --source-dir extension --artifacts-dir web-ext-artifacts
   unset WEB_EXT_API_KEY WEB_EXT_API_SECRET
   ```

2. **Install the companion app and register the MCP server.** Clone the tag of
   the release you installed, not `main`, so both halves match:

   ```bash
   git clone --branch v1.5.5 --depth 1 https://github.com/Jprdgza/zenbridge.git
   ```

   ```bash
   cd zenbridge && ./install.sh
   ```

   This writes the native messaging manifest for Firefox and Zen and a launcher,
   `host/launcher.local.sh` (not tracked by git), that runs your `python3`
   (override with `PYTHON=/path/to/python3`).
   It then prints the command to register the MCP server. Run it inside each
   project that should be able to use the browser:

   ```bash
   claude mcp add --scope local zenbridge -- /path/to/python3 -I /path/to/zenbridge/server/zenbridge_mcp.py
   ```

   `--scope local` is private to you and that project. (`--scope project` writes
   `.mcp.json` into the repo, so everyone who clones it gets the entry.)

   Without `--global`, `install.sh` also removes a registration for every
   project and the Claude desktop chat entry if an older version (or `--global`)
   added them, and prints what it removed.

   `./install.sh --global` instead registers it for every Claude Code project and
   for Claude desktop chats (quit and reopen the app afterwards). That's handier,
   but riskier: while Claude is on, any Claude session can then drive your
   logged-in browser, including one started in a repo you just cloned or a chat
   reading a hostile document, and a prompt injection there can too.

3. **Restart the browser.** The add-on's settings page shows "Companion app:
   connected" once everything is in place, and the toolbar button shows a
   yellow **!** if the app is missing. In Claude Code, `/mcp` should list
   `zenbridge` in the projects where you registered it.

## Using it

- **Turn Claude on:** click the zenbridge toolbar button on a new tab (or press
  **Alt+Shift+C**), then click **Turn Claude on** and allow the prompt. The
  button gets an **AI** badge, and Claude can open and drive its own tabs. It
  turns itself off after 8 hours.
- **Hand Claude one of your tabs:** click the toolbar button on that tab (**ON**
  badge). Click again to take it back. Each is taken back after 8 hours. Handed-over tabs reset when the browser
  restarts.
- **Turn everything off:** **Alt+Shift+K**. This releases every tab and revokes
  the permission, so Claude stays off until you turn it on again.
- **zenbridge asks you** in a small window of its own before every file upload
  (it shows each file with its folder, and the site receiving them), and before
  Claude moves between public websites and local addresses like localhost or your
  home network. It also asks the first time Claude opens or uses a site you
  haven't handed it or allowed since you turned it on (showing the whole
  address), and the first time Claude does anything on one site that could carry
  what it read on another: opening an address there, typing, filling, pressing
  keys, clicking, hovering, dragging, scrolling, restyling or resizing. Links a
  site showed on its own pages can be followed back to it without asking. Web
  pages can't see or click that window, only a mouse click on Allow says yes,
  and no answer within 60 seconds counts as no. When the question is about
  entering something, it shows the exact text. It asks once per pair of sites, so
  later text on the same pair isn't shown.
- **To browse in a tab you handed to Claude, take it back first** (click the
  toolbar button). While Claude has the tab, page loads to a site you haven't
  allowed are stopped, including links you click and redirects such as a
  sign-in page on another site. Claude is told which site was stopped.
- **Too many actions pause Claude:** more than 600 tool calls in 10 minutes
  pauses it (the badge shows **II**) until you click the toolbar button.

### Settings

Open the add-on's settings (`about:addons` → zenbridge → Preferences, or the
link on the Turn Claude on page):

| Setting | Default | |
|---|---|---|
| Go anywhere | off | Let Claude visit any site in its tabs. When off, it stays on the sites you hand it. **With it on, any page Claude reads can try to get it to send data to any site**, for example in a link's address. zenbridge asks before Claude opens a site it hasn't used, before an address with more than 200 characters after the `?` or `#`, and before Claude carries data from one site into another, but read those windows before you click Allow. |
| Stay on across restarts | off | Keep Claude on when the browser restarts. Either way it turns itself off 8 hours after you turned it on, or with Alt+Shift+K. |
| Let Claude use tabs it opens | on | Tabs Claude opens are handed to it automatically, on allowed sites only. |
| Show activity | on | Glow, cursor and highlight while Claude works. |
| Group Claude's tabs | on | Keep Claude's tabs in a "Claude" tab group. |
| Cursor pause | 200 ms | How long the cursor rests on its target before acting. |
| Local addresses | localhost, 127.0.0.1, [::1] | Any port. A tab you hand Claude on one of these may use all of them, and Claude can open them while it's on. A tab on a public site never can, unless you Shift+click to add one, so a page there can't steer Claude into your dev servers. |

## Privacy

- The extension sends nothing over the network itself. Page text, screenshots
  and URLs of the tabs you hand Claude go to the companion app on your computer
  and from there to Claude Code, which sends them to Anthropic as part of your
  conversation. That's why the add-on declares website content and browsing
  activity at install time. `read_tree` includes the values of ordinary form
  fields so Claude can check what it filled in. Sensitive fields (see above;
  best effort, by field type, name and label) and values that look like a
  token or key are never read. Selectors that test `value`, or part of a form
  field's or an address's text (`^=`, `*=` and the like), are refused, since the
  yes or no would give it away. **Screenshots are the exception:** they show the
  page as you see it, so a card number or key that is visible on screen is in the
  picture.
- The console and network logs are only kept for tabs Claude can see, start
  when Claude first asks for them, and stay in browser memory. URL parameters
  with secret-sounding names, and path segments, values and fragments that look
  like tokens (JWTs, long hex or UUIDs, long random strings), are replaced with
  `REDACTED`. The same masking applies to every URL Claude gets back: tab
  lists, page and link addresses, and where `navigate` landed.
- Once Claude has worked on public websites, `tabs_list` shows your local tabs
  (and the other way round) only as "local" or "public", with no title or URL,
  until you allow that crossing. A local page's address can hold a login token
  (Jupyter's `?token=`, for example).
- Every action is logged locally to `~/Library/Logs/zenbridge/actions.jsonl`
  (`~/.local/state/zenbridge/` on Linux): time, tool, tab, URL and outcome.
  Text Claude types, keys it presses, form values, uploaded file contents and
  CSS it injects are recorded only as a length, URLs are logged with tokens and
  passwords masked, and
  screenshots are never logged. The log rotates at 5 MB, keeping one old file.

```bash
tail -f ~/Library/Logs/zenbridge/actions.jsonl
```

## Security notes

- Nothing listens on a network port. The socket lives in a `0700` directory,
  is `0600`, and the companion app checks that the connecting process belongs
  to you.
- The extension has no content scripts and no message listeners, so web pages
  have nothing to talk to. Page actions are a fixed set of functions injected
  into allowed tabs only, and each one re-checks the page's origin before acting.
- Every message is validated against `schema/tools.json`, in Python in the
  companion app and server and in JS in the extension. Settings are re-checked
  every time they're read.
- Every tool result and error message is wrapped in "untrusted content"
  markers with a fresh random tag, and element tag names a page made up
  (custom elements) come back only as `custom-element`. Prompt injection from
  web pages is still a real risk. Don't hand Claude
  tabs it doesn't need, especially logged-in ones.
- Uploads, moves between public websites and local addresses, sites Claude
  hasn't used yet, and moving data from one site to another wait for your
  click in a zenbridge window, which neither web pages nor the MCP server can
  answer. The "Claude is working" overlay lives in the browser's top layer and
  is put back on top and checked inside each action, right before and right
  after it; a page that is caught hiding or covering it gets no actions. Between
  actions a page can still draw over it, so trust the **WORK** badge on the
  toolbar button, not the page.
- Local addresses are recognised by address, not just by name: private and
  link-local ranges, IPv4-mapped IPv6, `.local`/`.internal`/`.lan` names, names
  whose DNS answer is local, and sites served from a local address (DNS
  rebinding) all count as local. A name is looked up only after you allow the
  site, since the lookup alone would send the name out.
- These checks also cover going back and forward, reloads, links Claude clicks
  and redirects: in Claude's tabs, a page load to a site you haven't allowed, or
  across the public/local line, is cancelled before it is sent. That only covers
  the page itself: what a page loads into itself (images, scripts, frames) is up
  to the page.
- Pages can tell when zenbridge's overlay is showing, so a page can behave
  differently while Claude acts on it than when you look at it yourself. Don't
  rely on a page looking harmless to you.
- `tab_switch` only changes the active tab inside its window. It never raises
  or focuses the window, so your typing in other apps doesn't land in a page
  Claude controls.
- **Any program running as you can use zenbridge while Claude is on.** The
  socket only checks that the caller is your user, so while Claude is on (or a
  tab is handed over), any process running as you can connect and drive
  Claude's tabs, just like Claude. zenbridge doesn't protect you from malware
  running as you. Turn Claude off with Alt+Shift+K when you aren't using it.

## Limitations

- Clicks and key presses are synthetic (`isTrusted=false`), so sites that
  check for that (CAPTCHAs, some payment and login widgets) ignore them. Chrome
  extensions can work around this with a debugger API that Firefox doesn't
  offer.
- Google Docs: Claude can type text (new lines included) and press keys, but
  not delete, select or paste, because Docs only takes those from real
  keystrokes. `find` lists the document as a text box named "Document content".
- Only the top frame can be clicked or read. Typing follows focus into a
  same-origin iframe (that's how Google Docs takes input), never a cross-origin
  one.
- A tab in a minimized window or another workspace may not render for a
  screenshot; switch to it and try again.
- With go-anywhere off, screenshots are refused when the page has any
  cross-origin iframe. With it on, zenbridge asks before a screenshot shows
  frames from sites you haven't allowed.
- The OS file picker, native `<select>` popups and OS dialogs can't be driven;
  use `file_upload` and `form_input` instead.
- Console capture starts the first time Claude asks for it, so messages logged
  while a page first loads can be missed.
- Uploads are limited to 10 files and 10 MB, from `~/Downloads` or `~/Desktop`,
  and each one needs your click on Allow. The folder Claude Code runs in is not
  included unless you add it. Add folders with `ZENBRIDGE_UPLOAD_DIRS`
  (`:`-separated), e.g. `claude mcp add -e ZENBRIDGE_UPLOAD_DIRS=/path/to/project ...`.
  Hidden files, `~/Library`, `/private`, `/System`, `/Library`, `/var`, browser
  password, cookie and keychain files, and names that look like keys or
  credentials (`*password*`, `*.env`, `env.*`, `*.pem`, `*.key`, `*.p12`, `*.kdbx`, `*.tfstate`, `id_rsa`,
  `id_ed25519`, `*credential*`, `*secret*`, `service-account*.json`, ...) are
  always refused, as are files that contain a private key, and hard-linked
  files. A file created, changed or moved into `~/Downloads` or `~/Desktop` in
  the last 10 minutes waits until it's 10 minutes old (folders you list in
  `ZENBRIDGE_UPLOAD_DIRS` don't wait), so a page can't get Claude to copy a
  private file there and send it straight out.
- These folder and name rules are a backstop. **Your click on Allow is the real
  control**: the upload window shows each file's folder, size, what its contents
  look like (PDF, text, SQLite database, ...) and when it last changed. Don't
  allow an upload you didn't ask for.
- Several Claude Code sessions can share the browser, but they take turns.

## Development

```bash
python3 -m unittest discover -s tests
```

```bash
cd tests/js && node --test
```

The overlay check and typing into frames also run in a real browser. This opens
`tests/browser/overlay.html` and `tests/browser/frames.html`, each in a throwaway
headless Zen profile, and prints every line (all should say PASS); pass a Firefox
binary as the argument to use it instead:

```bash
python3 tests/browser/run_overlay.py
```

`schema/tools.json` is the single source of truth. After editing it, run
`python3 gen_schema.py` to regenerate `extension/schema.js` (a test checks they
match). `extension/manifest.README.md` explains each permission.

Changes per version are in [CHANGELOG.md](CHANGELOG.md). Pushing a `v*` tag publishes a
release; see [docs/releasing.md](docs/releasing.md).

## Uninstall

```bash
./uninstall.sh
```

Then remove the add-on in `about:addons`.

## License

MIT
