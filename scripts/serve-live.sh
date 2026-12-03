#!/usr/bin/env bash
# Live session helper: start the trade-brief service with the project .env
# and expose it through a cloudflared QUICK tunnel, then print the public
# browser-agent URL the user opens on their phone.
#
#   bash scripts/serve-live.sh
#
# The user then opens:
#   https://<tunnel-host>/agent.html?agent=<AGENT_ACCOUNT_ID from .env>
# and pays with one click — the key is entered and used only on their phone.
#
# Ctrl-C stops both the tunnel and the service.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-4021}"
if [[ -f .env ]]; then
  # Pick PORT / AGENT_ACCOUNT_ID out of .env for the printed URL.
  env_port="$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2 | tr -d '[:space:]' || true)"
  [[ -n "${env_port:-}" ]] && PORT="$env_port"
  AGENT_ID="$(grep -E '^AGENT_ACCOUNT_ID=' .env | tail -1 | cut -d= -f2 | tr -d '[:space:]' || true)"
fi
AGENT_ID="${AGENT_ID:-0.0.xxxxxxxx}"

CLOUDFLARED="$HOME/workspace/bin/cloudflared"
if [[ ! -x "$CLOUDFLARED" ]]; then
  CLOUDFLARED="$(command -v cloudflared || true)"
fi
if [[ -z "${CLOUDFLARED:-}" || ! -x "$CLOUDFLARED" ]]; then
  echo "✗ cloudflared not found. Expected at ~/workspace/bin/cloudflared — download:" >&2
  echo "  curl -sL -o ~/workspace/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x ~/workspace/bin/cloudflared" >&2
  exit 1
fi

echo "🚀 Starting service on http://localhost:${PORT} (project .env)…"
node service/server.js &
SVC_PID=$!
cleanup() {
  kill "$SVC_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Wait for the service to answer before opening the tunnel.
for _ in $(seq 1 30); do
  if curl -sf "http://localhost:${PORT}/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -sf "http://localhost:${PORT}/health" >/dev/null || {
  echo "✗ Service did not come up on port ${PORT} — check the output above." >&2
  exit 1
}

echo ""
echo "🌐 Starting cloudflared quick tunnel…"
echo "   When the tunnel URL appears below, the browser agent is at:"
echo ""
echo "     https://<tunnel-host>/agent.html?agent=${AGENT_ID}"
echo ""
echo "   (the URL is also printed by cloudflared itself; Ctrl-C stops everything)"
echo ""

"$CLOUDFLARED" tunnel --url "http://localhost:${PORT}"
