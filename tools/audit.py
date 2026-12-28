#!/usr/bin/env python3
"""npm audit for the build tools, strict: any advisory of any severity fails, unless tools/audit_allow.json names it
with a reason and an expiry date that hasn't passed. The signing job runs these tools, so CI runs this before every release."""
import datetime
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def advisories(report):
    """{GHSA id: "package (severity): title"} from `npm audit --json`. Raises ValueError if it isn't a full report."""
    if not isinstance(report, dict) or "error" in report or not isinstance(report.get("vulnerabilities"), dict):
        raise ValueError(f"npm audit gave no report: {json.dumps(report)[:300]}")
    out, packages = {}, report["vulnerabilities"]
    for v in packages.values():
        for via in v["via"]:
            if isinstance(via, dict):
                m = re.search(r"GHSA(-[0-9a-z]{4}){3}$", via.get("url") or "")
                out[m.group(0) if m else str(via.get("url") or via.get("source"))] = f"{via['name']} ({via['severity']}): {via['title']}"
            elif via not in packages:
                raise ValueError(f"npm audit names {via} but doesn't describe it")
    if packages and not out:
        raise ValueError("npm audit reports vulnerable packages but no advisory")
    return out


def problems(found, allow, today):
    """Why this audit fails: one line per advisory that isn't allowed, or whose exception has run out or is incomplete."""
    entries = {}
    for e in allow:
        if not e.get("reason", "").strip() or not re.fullmatch(r"\d{4}-\d\d-\d\d", e.get("expires", "")):
            return [f"{e.get('id')}: an exception needs a reason and an expires date (YYYY-MM-DD)"]
        entries[e["id"]] = datetime.date.fromisoformat(e["expires"])
    out = []
    for gid, what in sorted(found.items()):
        if gid not in entries:
            out.append(f"{gid} {what}: not in tools/audit_allow.json")
        elif today > entries[gid]:
            out.append(f"{gid} {what}: its exception ran out on {entries[gid]}")
    return out


def main():
    run = subprocess.run(["npm", "audit", "--package-lock-only", "--json"], cwd=ROOT, capture_output=True, text=True)
    with open(os.path.join(ROOT, "tools", "audit_allow.json"), encoding="utf-8") as f:
        allow = json.load(f)
    try:
        found = advisories(json.loads(run.stdout))
    except ValueError as e:
        print(f"audit failed: {e}\n{run.stderr[-500:]}", file=sys.stderr)
        return 2
    bad = problems(found, allow, datetime.datetime.now(datetime.timezone.utc).date())
    for e in allow:
        print(f"{'allowed until ' + e['expires'] if e['id'] in found else 'no longer reported, remove it'}: {e['id']} {e['package']}")
    for line in bad:
        print(f"FAIL {line}", file=sys.stderr)
    print("audit ok" if not bad else f"{len(bad)} problem(s)")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
