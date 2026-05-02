#!/bin/sh
set -e

# plaid-mcp's persistent state (the SQLite DB) lives at $DB_PATH, which the
# Dockerfile defaults to /data/plaid-mcp.sqlite. /data is meant to be a
# mounted volume — if it isn't writable, fail loudly here rather than later
# when the first request blows up.
DB_DIR=$(dirname "${DB_PATH:-/data/plaid-mcp.sqlite}")
mkdir -p "$DB_DIR"
if ! touch "$DB_DIR/.write_check" 2>/dev/null; then
  echo "FATAL: cannot write to $DB_DIR — mount a persistent volume there." >&2
  exit 1
fi
rm -f "$DB_DIR/.write_check"

exec node dist/index.js
