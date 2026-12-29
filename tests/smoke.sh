#!/usr/bin/env bash
# One local relay and temporary database. Never start a desktop app or a remote Worker.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false
unset MYCELIUM_TOKEN MYCELIUM_HOME MYCELIUM_URL
state="$(mktemp -d)"
cleanup() {
  if [[ -n "${worker:-}" ]]; then
    kill "$worker" 2>/dev/null || true
    wait "$worker" 2>/dev/null || true
  fi
  rm -rf "$state"
}
trap cleanup EXIT
port="$(python3 -c 'import socket
with socket.socket() as s:
    s.bind(("127.0.0.1", 0))
    print(s.getsockname()[1])')"
release="test-$$-$port"
cd apps/server
wrangler=../../node_modules/.bin/wrangler
"$wrangler" d1 migrations apply DB --local --persist-to "$state" </dev/null
"$wrangler" dev --local --ip 127.0.0.1 --port "$port" --local-upstream "127.0.0.1:$port" \
  --upstream-protocol http --persist-to "$state" --var "MYCELIUM_RELEASE:$release" \
  >"$state/worker.log" 2>&1 </dev/null &
worker=$!
cd ../..
ready() {
  curl --max-time 2 -fs "http://127.0.0.1:$port/health" | grep -Fq "$release"
}
for _ in {1..30}; do
  ready && break
  kill -0 "$worker" 2>/dev/null || break
  sleep 1
done
ready || { tail -30 "$state/worker.log" >&2; exit 1; }
python3 tests/docs-smoke.py "$port"
python3 tests/browser-smoke.py "$port"
python3 tests/browser-recovery.py "$port"
node tests/claude-desktop-smoke.mjs "$port"
