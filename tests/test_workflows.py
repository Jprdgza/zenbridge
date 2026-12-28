"""ZB-13: the release workflow holds the AMO signing keys, so nothing it runs may move under it."""
import datetime
import importlib.util
import json
import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF = os.path.join(ROOT, ".github", "workflows")


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


@unittest.skipUnless(os.path.isdir(WF), "no GitHub workflows in this checkout")
class Workflows(unittest.TestCase):
    def files(self):
        return [os.path.join(WF, f) for f in sorted(os.listdir(WF)) if f.endswith((".yml", ".yaml"))]

    def test_every_action_is_pinned_to_a_full_commit_sha_with_its_version(self):
        seen = 0
        for f in self.files():
            for n, line in enumerate(read(f).splitlines(), 1):
                m = re.search(r"\buses:\s*(\S+)(.*)$", line)
                if not m:
                    continue
                ref, rest = m.group(1), m.group(2)
                if ref.startswith("./"):
                    continue  # this repository's own workflow
                seen += 1
                self.assertRegex(ref, r"^[\w.-]+/[\w.-]+(/[\w./-]+)?@[0-9a-f]{40}$", f"{os.path.basename(f)}:{n} {ref}")
                self.assertRegex(rest, r"#\s*v\d+\.\d+\.\d+\s*$", f"{os.path.basename(f)}:{n} needs a '# vX.Y.Z' comment")
        self.assertGreater(seen, 5)

    def test_checkouts_do_not_keep_the_token(self):
        for f in self.files():
            text = read(f)
            for m in re.finditer(r"uses: actions/checkout@\S+.*\n((?:\s+.*\n){0,3})", text):
                self.assertIn("persist-credentials: false", m.group(1), os.path.basename(f))

    def test_no_floating_tools(self):
        for f in self.files():
            text = read(f)
            self.assertNotRegex(text, r"npx\s+(--yes|-y)\b", os.path.basename(f))
            self.assertNotRegex(text, r"web-ext@", os.path.basename(f))
            self.assertNotRegex(text, r"npm (i|install)\b", os.path.basename(f))
            if "web-ext" in text:
                self.assertIn("npm ci --ignore-scripts", text, os.path.basename(f))

    def test_web_ext_is_pinned_exactly_in_package_json_and_the_lockfile(self):
        pkg = json.loads(read(os.path.join(ROOT, "package.json")))
        want = pkg["devDependencies"]["web-ext"]
        self.assertRegex(want, r"^\d+\.\d+\.\d+$", "an exact version, no ^ or ~")
        self.assertEqual(pkg.get("dependencies", {}), {}, "the extension has no runtime npm dependencies")
        lock = json.loads(read(os.path.join(ROOT, "package-lock.json")))
        entry = lock["packages"]["node_modules/web-ext"]
        self.assertEqual(entry["version"], want)
        self.assertTrue(entry["integrity"].startswith("sha512-"))
        self.assertEqual(lock["packages"][""]["devDependencies"]["web-ext"], want)

    def test_dependabot_watches_the_actions_and_npm(self):
        text = read(os.path.join(ROOT, ".github", "dependabot.yml"))
        self.assertIn("package-ecosystem: github-actions", text)
        self.assertIn("package-ecosystem: npm", text)

    def test_ci_audits_the_build_tools(self):
        """Finding 7: the web-ext tree the signing job uses is audited on every CI run (release runs CI first)."""
        ci = read(os.path.join(WF, "ci.yml"))
        self.assertRegex(ci, r"(?m)^\s+run: python3 tools/audit.py\s*$")
        self.assertIn("workflow_call", ci, "release.yml reuses CI, so the audit gates releases")
        self.assertIn("uses: ./.github/workflows/ci.yml", read(os.path.join(WF, "release.yml")))

    def test_released_file_gets_build_provenance_with_the_smallest_permissions(self):
        """ZB-13: the attestation job has the OIDC token and nothing else: no AMO keys, no write access to the code."""
        release = read(os.path.join(WF, "release.yml"))
        job = release[release.index("\n  attest:"):release.index("\n  # The install page")]
        self.assertRegex(job, r"uses: actions/attest-build-provenance@[0-9a-f]{40}  # v\d")
        perms = re.search(r"permissions:\n((?:      \S.*\n)+)", job).group(1)
        self.assertEqual(sorted(x.strip() for x in perms.splitlines()), ["attestations: write", "id-token: write"])
        self.assertNotIn("secrets.", job)
        self.assertIn("subject-digest: sha256:${{ needs.sign.outputs.sha256 }}", job)
        self.assertEqual(release.count("attestations: write"), 1)
        sign = release[release.index("\n  sign:"):release.index("\n  attest:")]
        self.assertNotIn("id-token", sign)
        self.assertIn('sha256sum "$FILE"', sign)

    def test_readme_installs_from_the_release_tag_and_signs_with_the_pinned_tool(self):
        text = read(os.path.join(ROOT, "README.md"))
        version = json.loads(read(os.path.join(ROOT, "extension", "manifest.json")))["version"]
        self.assertIn(f"git clone --branch v{version} ", text)
        self.assertNotIn("npx", text)
        self.assertIn("npm ci --ignore-scripts", text)
        self.assertIn("read -rs WEB_EXT_API_SECRET", text)
        self.assertNotRegex(text, r"WEB_EXT_API_(KEY|SECRET)=")

    def test_lint_never_runs_next_to_the_signing_keys(self):
        release = read(os.path.join(WF, "release.yml"))
        sign = release[release.index("\n  sign:"):release.index("\n  attest:")]
        self.assertIn("secrets.AMO_API_KEY", sign)
        self.assertNotIn("web-ext lint", sign)
        self.assertNotIn("npm run lint", sign)

    def test_web_ext_is_new_enough(self):
        """web-ext 8.x pulled in critical advisories; 10.9.0 is the floor."""
        want = json.loads(read(os.path.join(ROOT, "package.json")))["devDependencies"]["web-ext"]
        self.assertGreaterEqual(tuple(int(x) for x in want.split(".")), (10, 9, 0))

    def run_blocks(self, text):
        """The script of every `run:` step (one line, or the indented block after `run: |`)."""
        lines, out, i = text.splitlines(), [], 0
        while i < len(lines):
            m = re.match(r"^(\s*)(?:- )?run:\s*(.*)$", lines[i])
            i += 1
            if not m:
                continue
            if m.group(2) not in ("|", ">", "|-", ">-"):
                out.append(m.group(2))
                continue
            block, base = [], len(m.group(1))
            while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > base):
                block.append(lines[i])
                i += 1
            out.append("\n".join(block))
        return out

    def test_no_expressions_pasted_into_scripts(self):
        """Finding 8: ${{ steps.* }} (and other outputs) go through env:, so a value can't become shell code."""
        for f in self.files():
            blocks = self.run_blocks(read(f))
            self.assertTrue(blocks, f)
            for b in blocks:
                self.assertNotIn("${{ steps.", b, os.path.basename(f))
                self.assertNotIn("${{ needs.", b, os.path.basename(f))
                self.assertNotIn("${{ github.event", b, os.path.basename(f))

    def test_run_block_parser_sees_pasted_expressions(self):
        bad = 'steps:\n  - name: x\n    run: |\n      echo "${{ steps.a.outputs.b }}"\n  - run: echo ok\n'
        self.assertIn("${{ steps.", self.run_blocks(bad)[0])
        self.assertEqual(self.run_blocks(bad)[1], "echo ok")

    def test_release_keeps_its_guards(self):
        text = read(os.path.join(WF, "release.yml"))
        self.assertIn('tags: ["v*"]', text)
        self.assertRegex(text, r"(?m)^permissions:\n  contents: read")
        self.assertIn("name: release", text)
        self.assertIn("--verify-tag", text)


class Audit(unittest.TestCase):
    """tools/audit.py: named exceptions with a reason and an end date; everything else fails (ZB-13)."""

    def setUp(self):
        path = os.path.join(ROOT, "tools", "audit.py")
        if not os.path.exists(path):
            self.skipTest("no audit script in this checkout")
        spec = importlib.util.spec_from_file_location("zb_audit", path)
        self.a = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.a)

    def report(self, *ids, severity="high"):
        return {"vulnerabilities": {"x": {"via": [{"name": "x", "severity": severity, "title": "t", "url": f"https://github.com/advisories/{i}"} for i in ids]},
                                    "y": {"via": ["x"]}}}

    def test_only_named_unexpired_advisories_pass(self):
        one, two = "GHSA-aaaa-bbbb-cccc", "GHSA-dddd-eeee-ffff"
        allow = [{"id": one, "package": "x", "reason": "why", "expires": "2027-01-31"}]
        day = datetime.date(2027, 1, 31)
        found = self.a.advisories(self.report(one))
        self.assertEqual(self.a.problems(found, allow, day), [])
        self.assertIn("ran out", self.a.problems(found, allow, day + datetime.timedelta(days=1))[0])
        self.assertIn(two, self.a.problems(self.a.advisories(self.report(one, two, severity="low")), allow, day)[0])
        self.assertEqual(self.a.problems({}, allow, day), [])
        for bad in ({"reason": ""}, {"expires": "someday"}):
            self.assertTrue(self.a.problems(found, [{**allow[0], **bad}], day))

    def test_a_failed_audit_is_not_a_pass(self):
        for r in ({}, [], None, {"error": {"code": "ENETUNREACH"}}, {"vulnerabilities": {"y": {"via": ["gone"]}}}):
            with self.assertRaises(ValueError):
                self.a.advisories(r)

    def test_the_real_exceptions_are_complete_and_short_lived(self):
        for e in json.loads(read(os.path.join(ROOT, "tools", "audit_allow.json"))):
            self.assertRegex(e["id"], r"^GHSA(-[0-9a-z]{4}){3}$")
            self.assertGreater(len(e["reason"]), 20)
            self.assertLess(datetime.date.fromisoformat(e["expires"]), datetime.date.today() + datetime.timedelta(days=200))


if __name__ == "__main__":
    unittest.main()
