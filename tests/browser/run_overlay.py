#!/usr/bin/env python3
"""Runs tests/browser/overlay.html, frames.html, fields.html and confirm.html, each in a throwaway headless Zen (or Firefox) profile,
and prints the results.

    python3 tests/browser/run_overlay.py [/path/to/zen-or-firefox]

Serves the repo on 127.0.0.1 (random port), opens each page with ?report, waits for its POST, exits 0 only if
every line of every page passed.
"""
import http.server, os, subprocess, sys, tempfile, threading

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BROWSER = sys.argv[1] if len(sys.argv) > 1 else "/Applications/Zen.app/Contents/MacOS/zen"
PAGES = ["overlay.html", "frames.html", "fields.html", "confirm.html"]
result = {}
done = threading.Event()


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def log_message(self, *a):
        pass

    def do_POST(self):
        if self.path == "/result":
            n = min(int(self.headers.get("Content-Length", "0")), 100000)
            result["text"] = self.rfile.read(n).decode("utf-8", "replace")
            done.set()
        self.send_response(204)
        self.end_headers()


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
ok = True
for page in PAGES:
    result.clear()
    done.clear()
    url = f"http://127.0.0.1:{srv.server_address[1]}/tests/browser/{page}?report"
    with tempfile.TemporaryDirectory() as prof:
        p = subprocess.Popen([BROWSER, "--headless", "--no-remote", "--profile", prof, url],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            done.wait(60)
        finally:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
    text = result.get("text", "TIMEOUT (no result from the page)")
    print(f"== {page}\n{text}")
    ok = ok and text.startswith("ALLPASS")
srv.shutdown()
sys.exit(0 if ok else 1)
