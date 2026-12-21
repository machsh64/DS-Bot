#!/bin/sh
# Source launcher for Linux and POSIX terminals.
cd "$(dirname "$0")" || exit 1
exec node scripts/start.mjs "$@"
