#!/usr/bin/env bash
RUN="${OAUTH_E2E_DIR:-/tmp/oauth-e2e}"
for f in "$RUN"/*.pid; do
  [ -e "$f" ] || continue
  kill "$(cat "$f")" 2>/dev/null || true
  rm -f "$f"
done
docker rm -f oauth-e2e-mongo >/dev/null 2>&1 || true
