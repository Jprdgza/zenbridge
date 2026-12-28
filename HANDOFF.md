# Handoff: second security review (1.5.6, 2026-12)

Ten findings, one commit each, on top of 1.5.5. Run everything from the repo root:

```bash
python3 -m unittest discover -s tests
(cd tests/js && node --test)
python3 tests/browser/run_overlay.py   # headless Zen or Firefox; CI runs it in Firefox
python3 tools/audit.py                 # after npm ci --ignore-scripts
```

| Finding | What changed | Where |
|---|---|---|
| 1 (ZB-01, 02, 04) | One rule for carrying data between sites; unapproved page loads are cancelled | `background.js`: `needsOf`, `checkPage`, `checkDestination`, `blocked` |
| 2 (ZB-03) | No DNS lookup before Allow | `background.js`: `checkAddress` |
| 3 (ZB-05) | Screenshots check every frame, before and after (`webNavigation`) | `background.js`: `foreignFrames`, `checkFrames` |
| 4 (ZB-13) | Expiring audit exceptions, patched build tools, build provenance | `tools/audit.py`, `tools/audit_allow.json`, `release.yml` |
| 5 (ZB-07, 10) | Allow window order, exact text, focus delay; disguised URLs refused | `pages/confirm.*`, `schema/tools.json`, `zbcore.redact_url` |
| 6 (ZB-08) | First load of a new tab is guarded | `background.js`: `pending`, `openIn` |
| 7 (ZB-06) | Overlay always re-shown on top before acting; WORK badge | `actions.js`: `o.before`; `background.js`: `working` |
| 8 (ZB-12, 11) | One window and one deadline per call; tabs expire after 8 hours | `background.js`: `askUser`, `armedAt` |
| 9 (ZB-09) | Selectors and globs can't probe hidden values | `logic.js`: `zbSelectorProblem` |
| 10 (ZB-14, 15) | `form_input` fix, whole-file key scan, `mkstemp`, client deadline, trailing dots | several |

## Good to know

- Updating asks the user to accept the new `webNavigation` permission.
- `tools/audit_allow.json` holds six `domutils` advisories until 2027-03-31: domutils 4 breaks the linter's
  cheerio. After that date CI and releases fail until someone looks again.
- A second Allow window in one call happens only when a site the user just allowed turns out to be local.
- Screenshots show sensitive fields that are visible on the page. The README says so; they are not covered.
- `:is(input)[class^="x"]`-style selectors still pass for `class` and `id`: those hold no field values.
