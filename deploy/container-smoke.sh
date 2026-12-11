#!/usr/bin/env bash
# Tests the image exactly as it is deployed (ADR 0016): builds it, checks that unsafe production
# settings stop it from starting, runs it hardened (read-only, no capabilities, not root), waits for the
# HEALTHCHECK, runs the smoke test with a whole text-call mission inside it, and checks the drain.
#   deploy/container-smoke.sh            # locally or in CI (pnpm container:smoke)
set -euo pipefail
cd "$(dirname "$0")/.."
NAME=hablo-smoke
PORT=${SMOKE_PORT:-7318}
LIVE_SECRET=$(openssl rand -hex 32)
export LIVE_SECRET

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

echo "→ building the image"
docker build -q -t hablo:smoke . >/dev/null

refuses() {
  local why=$1; shift
  if docker run --rm -e PUBLIC_BASE_URL=https://hablo.invalid "$@" hablo:smoke >/dev/null 2>&1; then
    echo "✗ started $why"; exit 1
  fi
  echo "✓ refused to start $why"
}
refuses "without LIVE_SECRET"
refuses "with signatures off" -e LIVE_SECRET -e TWILIO_SIGNATURE=off
refuses "placing live calls for anyone" -e LIVE_SECRET -e OUTBOUND_MODE=live -e MUSE_API_KEY=x \
  -e TWILIO_ACCOUNT_SID=AC0 -e TWILIO_AUTH_TOKEN=x -e TWILIO_PHONE_NUMBER=+15550001111
refuses "putting real callers on the rule brain" -e LIVE_SECRET -e OUTBOUND_MODE=demo \
  -e TWILIO_ACCOUNT_SID=AC0 -e TWILIO_AUTH_TOKEN=x -e TWILIO_PHONE_NUMBER=+15550001111 \
  -e DEMO_RECEPTIONIST_NUMBER=+15550002222

echo "→ starting hardened on 127.0.0.1:$PORT"
docker run -d --name "$NAME" --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges:true -p "127.0.0.1:$PORT:7310" \
  -e LIVE_SECRET -e PUBLIC_BASE_URL=https://hablo.invalid -e DRAIN_SECONDS=5 hablo:smoke >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" = healthy ] && break
  sleep 2
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" = healthy ] ||
  { echo "✗ not healthy"; docker logs --tail 40 "$NAME"; exit 1; }
echo "✓ healthy as $(docker exec "$NAME" id -un)"

SMOKE_URL="http://127.0.0.1:$PORT" pnpm --filter @hablo/api smoke --mission

echo "→ docker stop drains, then exits cleanly"
docker stop -t 20 "$NAME" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ] ||
  { echo "✗ exit code $(docker inspect -f '{{.State.ExitCode}}' "$NAME")"; docker logs --tail 20 "$NAME"; exit 1; }
docker logs "$NAME" 2>&1 | grep -q '"msg":"draining"' || { echo "✗ no drain in the logs"; exit 1; }
echo "✓ drained and stopped"
