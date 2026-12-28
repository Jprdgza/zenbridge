"""install.sh / uninstall.sh in a throwaway HOME, with a fake `claude` command (ZB-9).

The scripts run from a copy of the repo, since install.sh writes host/launcher.local.sh into it."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

from helpers import ROOT

FAKE_CLAUDE = """#!/bin/sh
echo "$@" >> "$HOME/claude.log"
case "$*" in "mcp remove --scope user zenbridge") [ -f "$HOME/user-scope" ] && rm "$HOME/user-scope" && exit 0; exit 1 ;; esac
case "$*" in "mcp add --scope user"*) touch "$HOME/user-scope" ;; esac
exit 0
"""


@unittest.skipUnless(sys.platform == "darwin" and sys.version_info >= (3, 10) and os.path.exists(os.path.join(ROOT, "install.sh")),
                     "macOS install paths, Python 3.10+")
class InstallTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="zbhome")
        self.addCleanup(shutil.rmtree, self.home, True)
        bin_dir = os.path.join(self.home, "bin")
        os.makedirs(bin_dir)
        with open(os.path.join(bin_dir, "claude"), "w") as f:
            f.write(FAKE_CLAUDE)
        os.chmod(os.path.join(bin_dir, "claude"), 0o755)
        self.cfg_dir = os.path.join(self.home, "Library", "Application Support", "Claude")
        os.makedirs(self.cfg_dir)
        self.cfg = os.path.join(self.cfg_dir, "claude_desktop_config.json")
        self.root = os.path.join(self.home, "zenbridge")
        os.makedirs(self.root)
        for name in ("install.sh", "uninstall.sh"):
            shutil.copy2(os.path.join(ROOT, name), self.root)
        for name in ("host", "server", "common", "schema"):
            shutil.copytree(os.path.join(ROOT, name), os.path.join(self.root, name))
        self.server = os.path.join(os.path.realpath(self.root), "server", "zenbridge_mcp.py")
        self.env = {"HOME": self.home, "PATH": bin_dir + ":/usr/bin:/bin", "PYTHON": sys.executable}

    def run_script(self, *args):
        p = subprocess.run(["/bin/sh", os.path.join(self.root, args[0]), *args[1:]], env=self.env, cwd=self.home,
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr + p.stdout)
        return p.stdout

    def desktop(self):
        with open(self.cfg) as f:
            return json.load(f)["mcpServers"]

    def claude_log(self):
        with open(os.path.join(self.home, "claude.log")) as f:
            return f.read()

    def test_default_install_removes_every_project_registrations_and_global_adds_them_back(self):
        open(os.path.join(self.home, "user-scope"), "w").close()  # registered by an older install
        server = self.server
        with open(self.cfg, "w") as f:
            json.dump({"mcpServers": {"zenbridge": {"command": "python3", "args": ["-I", server]}, "other": {"command": "x"}},
                       "theme": "dark"}, f)
        out = self.run_script("install.sh")
        self.assertIn("removed: Claude Code user-scope (every project) MCP server 'zenbridge'", out)
        self.assertIn("removed: zenbridge from Claude desktop chats", out)
        self.assertIn("mcp remove --scope user zenbridge", self.claude_log())
        self.assertFalse(os.path.exists(os.path.join(self.home, "user-scope")))
        self.assertEqual(self.desktop(), {"other": {"command": "x"}}, "other servers are left alone")
        with open(self.cfg) as f:
            self.assertEqual(json.load(f)["theme"], "dark")

        out = self.run_script("install.sh")  # nothing left to remove: says so
        self.assertIn("none: no user-scope registration", out)
        self.assertIn("none: no zenbridge entry", out)

        self.run_script("install.sh", "--global")
        self.assertTrue(os.path.exists(os.path.join(self.home, "user-scope")))
        self.assertEqual(self.desktop()["zenbridge"]["args"][-1], server)

        out = self.run_script("uninstall.sh")
        self.assertIn("removed: Claude Code user-scope (every project) MCP server 'zenbridge'", out)
        self.assertIn("removed: zenbridge from Claude desktop chats", out)
        self.assertIn("mcp remove --scope local zenbridge", self.claude_log())
        self.assertNotIn("zenbridge", self.desktop())

    # ------------------------------------------------------------ finding 8
    def manifests(self):
        base = os.path.join(self.home, "Library", "Application Support")
        return [os.path.join(base, d, "NativeMessagingHosts", "zenbridge.json") for d in ("Mozilla", "Zen")]

    def test_generated_launcher_and_json_manifest(self):
        with open(os.path.join(self.root, "host", "launcher.sh"), "rb") as f:
            template = f.read()
        self.run_script("install.sh")
        with open(os.path.join(self.root, "host", "launcher.sh"), "rb") as f:
            self.assertEqual(f.read(), template, "the tracked launcher is never edited")
        local = os.path.join(os.path.realpath(self.root), "host", "launcher.local.sh")
        self.assertTrue(os.access(local, os.X_OK))
        with open(local) as f:
            self.assertIn(f"exec {sys.executable} -I ", f.read())
        for m in self.manifests():
            with open(m) as f:
                data = json.load(f)
            self.assertEqual(data["path"], local)
            self.assertEqual(data["allowed_extensions"], ["zenbridge@jprdgza.github.io"])
        p = subprocess.run([local, "--version"], capture_output=True, text=True, timeout=10, env=self.env)
        self.assertNotIn("not found", p.stderr)
        out = self.run_script("uninstall.sh")
        self.assertIn("removed " + os.path.join(os.path.realpath(self.root), "host", "launcher.local.sh"), out)
        self.assertFalse(os.path.exists(local))

    def test_temp_files_have_unguessable_names(self):
        """ZB-15: a link planted under the old, fixed temp names must not be written through."""
        victim = os.path.join(self.home, "victim.txt")
        with open(victim, "w") as f:
            f.write("mine")
        with open(self.cfg, "w") as f:
            json.dump({"mcpServers": {}}, f)
        planted = [os.path.join(self.root, "host", "launcher.local.sh.tmp"), self.cfg + ".zenbridge-tmp"] + [m + ".tmp" for m in self.manifests()]
        for p in planted:
            os.makedirs(os.path.dirname(p), exist_ok=True)
            os.symlink(victim, p)
        self.run_script("install.sh", "--global")
        self.run_script("install.sh")
        self.run_script("install.sh", "--global")
        self.assertEqual(os.stat(self.manifests()[0]).st_mode & 0o777, 0o644)
        self.run_script("uninstall.sh")
        with open(victim) as f:
            self.assertEqual(f.read(), "mine")
        left = [n for d in (self.cfg_dir, os.path.join(self.root, "host"), os.path.dirname(self.manifests()[0])) for n in os.listdir(d) if n.startswith(".zenbridge-")]
        self.assertEqual(left, [], "no temp files left behind")
        for name in ("install.sh", "uninstall.sh"):
            with open(os.path.join(ROOT, name)) as f:
                self.assertNotIn("O_TRUNC", f.read())

    def test_unsafe_python_or_root_paths_refused(self):
        for bad in ['/usr/bin/python3"; touch /tmp/zbpwn; "', "/usr/bin/$(id)", "/usr/bin/py`id`", "/usr/bin/py\nthon"]:
            env = {**self.env, "PYTHON": bad}
            p = subprocess.run(["/bin/sh", os.path.join(self.root, "install.sh")], env=env, cwd=self.home, capture_output=True, text=True, timeout=30)
            self.assertEqual(p.returncode, 1, bad)
            self.assertIn("PYTHON contains characters", p.stderr, bad)
        odd = os.path.join(self.home, "zen'bridge")
        shutil.copytree(self.root, odd)
        p = subprocess.run(["/bin/sh", os.path.join(odd, "install.sh")], env=self.env, cwd=self.home, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 1)
        self.assertIn("ROOT contains characters", p.stderr)
        for m in self.manifests():
            self.assertFalse(os.path.exists(m), "nothing written")

    def test_unknown_flag_refused(self):
        p = subprocess.run(["/bin/sh", os.path.join(self.root, "install.sh"), "--everywhere"], env=self.env, capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)


if __name__ == "__main__":
    unittest.main()
