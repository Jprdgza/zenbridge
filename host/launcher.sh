#!/bin/sh
# Template only: install.sh writes host/launcher.local.sh (untracked) with the Python it found, and the
# native messaging manifest points there. This file is never edited by the installer.
# Zen starts native hosts with a minimal PATH, so the interpreter is absolute.
# -I: isolated mode (ignores PYTHON* env vars, user site-packages and the cwd).
exec /usr/bin/python3 -I "$(dirname "$0")/zenbridge_host.py" "$@"
