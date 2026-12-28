# Changelog

Each version here is a tagged release on GitHub. Its `.xpi` is signed by
addons.mozilla.org when the release job has AMO keys; otherwise the release
carries an unsigned build, which is signed by uploading it to addons.mozilla.org.

## [1.5.6] - 2026-12-28

Fixes from a second security review.

- **One rule for moving data between sites.** After Claude reads one site,
  zenbridge asks before anything that could carry it to another: any address
  there (the path counts now, not only the part after `?`), and hovering,
  dragging, scrolling, restyling and resizing as well as typing and clicking.
  Everything a tool returns counts as reading, including tab titles in
  `tabs_list`. Links a site showed on its own pages don't ask.
- **Redirects and links can't take Claude to a site you haven't allowed.** In
  Claude's tabs such a page load is stopped before it is sent, and Claude is told
  which site it was. If you want to browse in a tab you handed over, take it back
  first. Sites that redirect to another address (`example.com` to
  `www.example.com`) ask once more for the new one.
- **No DNS lookup before you say yes.** A lookup sends the name out, so zenbridge
  now asks about a new site first ("address not checked yet") and looks up where
  it points after you allow it. If that is a local address, it asks again.
- **Screenshots check every frame.** zenbridge now asks the browser for the
  tab's full frame list before and after the capture, so a frame hidden in a
  shadow root, nested deeply or added at the last moment can't slip into the
  image. In go-anywhere mode it asks before showing frames from sites you
  haven't allowed. This needs the new **webNavigation** permission, so the
  browser asks you to accept it when the add-on updates.
- **Clearer Allow window.** The site comes first, then the reasons, then the full
  address or the exact text Claude would enter, in a box of its own; the buttons
  never scroll away. Allow wakes up one second after the window has focus, and
  sleeps again when it loses it.
- **Addresses that disguise their site are refused:** any `\` or `user@` part.
  `tab_open` and `navigate` report the site that really opened, and the log has
  it too.
- **The first load of a tab Claude opens is guarded** like every later one: a
  redirect to a site you haven't allowed, or an answer from a local address, is
  stopped and the tab closed.
- **The activity overlay is always put back on top right before an action,**
  so covers that clicks pass through no longer hide it. The toolbar badge says
  WORK while Claude uses a tab: a page can still draw over the overlay between
  actions, but never over the toolbar.
- **One window and one deadline per request.** Everything a request needs your OK
  for is in one window (uploads and reloads of several sites too), and 60 seconds
  after the request came in, nothing happens any more, even if you click Allow.
  Only a site that turns out to be at a local address asks a second time.
- **Tabs you hand over are taken back after 8 hours,** even when Claude isn't
  turned on as a whole.
- **No guessing at hidden values.** Selectors that test `value`, or match part of
  a form field's attributes or of an address, are refused, and `reload` matches
  the masked URL. More field names count as sensitive (German and Spanish
  passwords, private keys, sort codes, passports, tax IDs). The README now says
  that screenshots show whatever is visible, sensitive fields included.
- `form_input` works on text boxes again: it failed on every one of them.
- Uploads are checked for private keys all the way through, not just the first
  64 KB, and more names are refused (`*password*`, `*.env`, `env.*`,
  `wallet.dat`, copies of `logins.json`, SQLite side files of the cookie store).
- The companion app drops a client that sends no complete request in 10 seconds.
  The install scripts use temp files with unguessable names. The add-on store
  stays off limits when written with a trailing dot.
- **Releases can be verified.** Each released file now has build provenance:
  `gh attestation verify <file> --repo Jprdgza/zenbridge`. The build tools'
  known advisories are patched, or named with a reason and an end date in
  `tools/audit_allow.json`; anything else stops a release.
- `inject_css` refuses custom properties and text in `content`. A screenshot is
  thrown away if the tab changes site while it is taken.

## [1.5.5] - 2026-12-05

Fixes from the December 2026 security assessment.

- **Moving data between sites asks you first.** The first time Claude opens a
  site it hasn't used since you turned it on, zenbridge shows the whole address
  (query included) and waits for Allow. After Claude has read one site, the
  first time it types, fills a form, presses keys or clicks on another site
  asks too (once per pair of sites). In go-anywhere mode an address with more
  than 200 characters after the `?` or `#` always asks.
- **`tabs_list` respects the public/local line.** Once Claude has worked on
  public sites, local tabs show only their zone, with no title or URL, until you
  allow that crossing (and the other way round). Every URL returned to Claude
  (tab lists, `read_page` and `read_tree` addresses and links, `navigate`) has
  tokens and passwords masked.
- **More fields count as sensitive.** Besides passwords, one-time codes and
  card fields marked as such, zenbridge now refuses to type into, fill or read
  fields whose name or label (aria-label, `<label>`, placeholder) says card
  number, expiry, CVC, PIN, IBAN, routing or account number, recovery or backup
  code, 2FA, API key, secret or token. `read_tree` also hides values that look
  like a token in any field. It is best effort: an unlabelled field can't be
  recognised.
- **Staging a file for upload is harder.** Hard-linked files and files that
  contain a private key are refused. A file created, changed or moved into
  `~/Downloads` or `~/Desktop` in the last 10 minutes waits until it's 10
  minutes old (folders in `ZENBRIDGE_UPLOAD_DIRS` don't wait). The upload window
  now shows what each file's contents look like and when it last changed.
- **Everything from the page is marked untrusted.** Results of `key`,
  `form_input`, `scroll`, `wait_for`, `file_upload` and every other tool, and
  all error messages, are now wrapped in the untrusted-content markers. Custom
  element names come back only as `custom-element`, including in errors.
- **History, reloads and redirects respect the public/local line.** After
  Claude has been on both public sites and local addresses, `navigate` back or
  forward asks first, and wherever it lands is checked. `reload` checks each
  tab like any other tool. In Claude's tabs, a page load that would cross the
  line without your OK (a redirect, a link it clicked) is cancelled before the
  request is sent.
- **Build tools updated.** web-ext is now 10.9.0 (pinned exactly), which
  clears the critical and high advisories in 8.10.0's dependencies. CI runs
  `npm audit --audit-level=high` on them before every release.
- **Smaller fixes:** `tab_switch` no longer brings the browser window to the
  front. 6to4 addresses (`2002::/16`) count by the IPv4 inside them, and
  `64:ff9b:1::/48` counts as local. `install.sh` checks the Python and folder
  paths, writes the native manifest with a JSON library, and puts the Python
  path in a new untracked `host/launcher.local.sh` instead of editing
  `host/launcher.sh`. The release workflow passes step outputs through
  environment variables.
- **Tools carry MCP annotations** saying which only read and which act on the
  web, so Claude Code can treat them differently.
- **Fixed:** a question about moving between public sites and local addresses
  during `click`, `read_page` and other page tools could outlast the companion
  app's 15-second wait. Every tool that can ask now waits for your answer.

## [1.5.4] - 2026-11-29

- **Typing works in Google Docs.** Docs takes typing in a hidden frame, which
  zenbridge couldn't reach. `type` and `key` now follow focus into a frame from
  the same site and send text the way Docs accepts it, new lines included.
  Deleting, selecting and pasting still don't work there.
- **`find` and `read_tree` show the Docs document** as a text box named
  "Document content". Before, the only text boxes they listed were the title,
  zoom and font size, so text could land in the wrong place. Typing by that
  ref works even when focus is on the toolbar.
- **Key presses carry the older key codes** some editors still read.
- **Clearer error** when the focused element isn't editable: it says to click
  into the text first or use a ref.
- **Fixed:** `read_tree`, `find`, `key`, `hover`, `drag`, `form_input` and
  `wait_for` (new in 1.5.3's overlay check) returned "page origin changed"
  every time while activity cues were on, and skipped that check when they
  were off.

## [1.5.3] - 2026-11-19

Fixes from the final round of the outside security review.

- **The "Claude is working" overlay is checked inside each action**, right
  before and right after it, so a page can't put something over it between the
  check and the action. Page popovers or dialogs that open while Claude acts
  are pushed back under the overlay, and a page that keeps doing it gets no more
  actions. If a page still covers it, the action is refused.
- **Local addresses are recognised by address, not just by name.** Home and
  office network addresses (192.168.x, 10.x, 172.16-31.x, 100.64/10, 169.254.x,
  fc00::/7, fe80::/10), IPv4-mapped IPv6 like `[::ffff:127.0.0.1]`, names ending
  in `.local`, `.internal`, `.lan` or `.home.arpa`, single-word names like
  `http://router/`, and public names that point at a local address (checked
  with DNS) all count as local, so Claude asks before moving there from a public
  site. A site that turns out to be served from a local address (DNS rebinding)
  is blocked in tabs Claude controls until you allow it. This adds the `dns` and
  `webRequestBlocking` permissions.
- The Allow window now takes only a mouse click on Allow, never Enter or Space,
  and starts with "Don't allow" focused. The upload prompt shows each file's
  folder (`~/Downloads/report.pdf`), not just its name.
- **Action limit:** more than 600 tool calls in 10 minutes pauses Claude (the
  badge shows **II**) until you click the toolbar button. The action log records
  it with the outcome `paused`.
- Release builds are harder to tamper with: every GitHub Action is pinned to a
  full commit, `web-ext` is pinned exactly with a lockfile, and Dependabot
  proposes updates.

## [1.5.2] - 2026-11-19

Fixes from a second outside security review.

- **Every `file_upload` asks you first**, in a small zenbridge window that shows
  the files, their sizes and the site receiving them. Only your click on Allow
  sends them; Don't allow, closing the window, Alt+Shift+K or 60 seconds without
  an answer refuses the upload. Web pages and the MCP server can't answer it.
- Files that look like keys or credentials (`*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `*.jks`, `*.kdbx`, `*.ovpn`, `*.tfstate`, `id_rsa`, `id_ed25519`,
  `*credential*`, `*secret*`, `service-account*.json`, ...) are always refused.
- The folder Claude Code runs in is no longer an upload folder by default; add
  it with `ZENBRIDGE_UPLOAD_DIRS` if you want it. The action log records which
  site received each upload.
- **Claude asks before moving between public websites and local addresses**
  (localhost etc.): opening or navigating to a local address after reading a
  public page, the other way round, or opening localhost when you never handed
  Claude a local tab yourself. Each site you allow is asked once until Claude is
  turned off.
- The "Claude is working" overlay can't be hidden or covered by the page. It
  sits in the browser's top layer and is put back if the page removes or
  restyles it. If it still isn't showing, Claude won't act on that page.
- Updating from 1.5.0 or 1.5.1 turns "Stay on across restarts" off once if it was
  saved as on (older versions saved every setting whenever you changed one), and
  a page explains why. The settings page now saves only what you changed.
- `install.sh` without `--global` removes an every-project registration and the
  Claude desktop chat entry left by an older install, and says so;
  `uninstall.sh` removes both, plus the registration for the folder you run it in.
- README: the security notes say plainly that any program running as you can
  use zenbridge while Claude is on.

## [1.5.1] - 2026-11-18

Security fixes from an outside review.

- **`file_upload` only takes files from the folder Claude Code runs in, `~/Downloads`
  and `~/Desktop`** (add more with `ZENBRIDGE_UPLOAD_DIRS`). Browser password, cookie
  and keychain files, `~/Library`, `/private`, `/System`, `/Library` and `/var` are
  always refused. Folders are compared by inode, so changing letter case no longer
  gets around the rules.
- A tab you hand Claude on a public site no longer has your local addresses
  (localhost etc.) in scope. Claude can open them while it's on, or from a tab you
  armed on one.
- "Stay on across restarts" is now off by default, and Claude turns itself off 8
  hours after you turned it on, restarts included.
- `install.sh` registers the MCP server per project by default (it prints the
  command); `./install.sh --global` keeps the old every-project registration.
- URLs in the action log are masked like the network log, and both now also mask
  token-shaped path segments, values and fragments.
- Fields named like API keys, secrets, tokens and SSNs are treated like password
  fields.

## [1.5.0] - 2026-11-17

Most of what Claude in Chrome can do, except running arbitrary JavaScript.

- New tools: `read_tree` (accessibility tree with `ref_N` handles), `find`, `hover`,
  `drag`, `key`, `form_input`, `wait_for`, `file_upload`, `console_messages`,
  `network_requests` and `resize_window`.
- `click`: target by `ref`; right/middle button, double/triple click, modifier keys.
- `type` and `scroll` accept a `ref`; `scroll` can scroll an element into view or
  scroll the box around it, and says which it scrolled.
- `navigate`: `history: "back"` / `"forward"`, and it now waits for the new page
  before returning, so the next action doesn't hit the old one.
- `screenshot`: `region` for a zoomed-in 2× crop.
- New permission: `webRequest` (observe only), for the network log. The log is only
  kept for tabs Claude can see, in memory, with tokens and keys in URLs redacted.
- Password, one-time-code and card fields stay off limits for reading, `form_input`
  and every key press. Uploads refuse hidden files and system folders, up to 10 MB.
- Keys, form values and uploaded data are logged only as a length.

## [1.4.0] - 2026-11-16

First public release.

- Tools: `tabs_list`, `tab_open`, `tab_close`, `tab_switch`, `navigate`, `reload`,
  `read_page`, `screenshot`, `click`, `type`, `scroll` and `inject_css`.
- Claude stays on across restarts once you turn it on (Alt+Shift+K turns it off).
- Settings page: go anywhere, auto-handover of tabs Claude opens, activity cues,
  tab group, cursor pause and local addresses.
- Activity cues (glow, label, cursor) and the "Claude" tab group, in Catppuccin colors.
- Several Claude Code sessions can share one browser; they take turns.
- Action log with typed text and CSS redacted, rotated at 5 MB.
