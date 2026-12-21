#!/bin/sh
# Double-click launcher for macOS (Finder). Keeps the Terminal window open on failure.
cd "$(dirname "$0")" || exit 1
node scripts/start.mjs "$@"
code=$?
if [ "$code" -ne 0 ]; then
  printf 'Press Enter to close...'
  read -r _
fi
exit "$code"
