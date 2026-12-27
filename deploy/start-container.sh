#!/usr/bin/env bash
set -euo pipefail

runuser -u node -- node --import tsx server/startup.ts &
api_pid=$!
nginx -g 'daemon off;' &
web_pid=$!

shutdown() {
  kill -TERM "$api_pid" "$web_pid" 2>/dev/null || true
  wait "$api_pid" "$web_pid" 2>/dev/null || true
}
trap shutdown EXIT
trap 'exit 0' TERM INT
wait -n "$api_pid" "$web_pid"
