#!/usr/bin/env bash
# Deploys Hablo to the homelab: copies the sources, builds the image there and restarts (ADR 0016).
#   deploy/deploy.sh [ssh-target] [--sync-env] [--tunnel]
#     ssh-target  default franciscodlx@nitro-lab (Tailscale on: it is MagicDNS)
#     --tunnel    hands the tunnel token from deploy/infra (`pnpm infra:apply` first) to the server
#                 (~/hablo/tunnel.env, mode 600) without printing it. Once there, every deploy starts
#                 the tunnel connector with the app (ADR 0018).
#     --sync-env  copies YOUR local .env to the server (~/hablo/.env, mode 600), e.g. once Twilio and
#                 Muse are set up. Its content is never printed. What is fixed for this deployment
#                 (NODE_ENV, PUBLIC_BASE_URL, ports, paths, signatures) comes from compose.yaml.
#                 It is checked first with those on top (scripts/check-env.ts): an .env the production
#                 container would refuse is never copied.
# The first time, with no .env on the server, it writes a showcase one: simulated phone network (web
# text calls, no telephony costs) with a random LIVE_SECRET and PRESENTER_KEY.
# A running container drains first: new callers hear "busy" and calls in progress get 50 seconds.
set -euo pipefail
TARGET="franciscodlx@nitro-lab"
SYNC_ENV=false
TUNNEL=false
for arg in "$@"; do
  case "$arg" in
    --sync-env) SYNC_ENV=true ;;
    --tunnel) TUNNEL=true ;;
    *) TARGET="$arg" ;;
  esac
done
cd "$(dirname "$0")/.."

echo "→ copying sources to $TARGET:~/hablo/src"
COPYFILE_DISABLE=1 tar czf - --exclude=node_modules --exclude=dist --exclude='.data' --exclude='*.test.ts' \
  package.json pnpm-lock.yaml pnpm-workspace.yaml Dockerfile .dockerignore \
  apps/api/package.json apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/src \
  apps/web/package.json apps/web/tsconfig.json apps/web/vite.config.ts apps/web/index.html apps/web/public apps/web/src \
  deploy/compose.yaml |
  ssh "$TARGET" 'rm -rf ~/hablo/src && mkdir -p ~/hablo/src && tar xzf - -C ~/hablo/src'

if $SYNC_ENV; then
  [ -f .env ] || { echo "No local .env"; exit 1; }
  # A .env the container refuses would take the site down (ADR 0024): check it first, as compose reads it.
  pnpm --silent --filter @hablo/api exec tsx --env-file=../../.env scripts/check-env.ts
  echo "→ copying the local .env to the server (mode 600)"
  ssh "$TARGET" 'umask 077; cat > ~/hablo/.env' < .env
fi

if $TUNNEL; then
  echo "→ handing the tunnel token to the server (mode 600)"
  token=$(tofu -chdir=deploy/infra output -raw tunnel_token) ||
    { echo "No tunnel yet: run 'pnpm infra:apply' first"; exit 1; }
  printf 'TUNNEL_TOKEN=%s\n' "$token" | ssh "$TARGET" 'umask 077; cat > ~/hablo/tunnel.env'
  unset token
fi

echo "→ building and starting"
ssh "$TARGET" bash -s <<'REMOTE'
set -euo pipefail
cd ~/hablo
if [ ! -f .env ]; then
  umask 077
  {
    echo "OUTBOUND_MODE=simulated"
    echo "LIVE_SECRET=$(openssl rand -hex 32)"
    echo "PRESENTER_KEY=$(openssl rand -hex 16)"
  } > .env
  echo "  showcase .env created. Presenter key: ssh to the server and 'grep PRESENTER_KEY ~/hablo/.env'"
fi
profiles=()
[ -f tunnel.env ] && profiles=(--profile tunnel)
docker compose -f src/deploy/compose.yaml "${profiles[@]}" up -d --build
for _ in $(seq 1 40); do
  if curl -sf http://127.0.0.1:7310/healthz >/dev/null; then
    echo "  up: $(curl -s http://127.0.0.1:7310/healthz)"; exit 0
  fi
  sleep 2
done
echo "  no answer; last logs:"; docker compose -f src/deploy/compose.yaml "${profiles[@]}" logs --tail 50; exit 1
REMOTE

echo "→ public: $(curl -s -o /dev/null -w '%{http_code}' https://hablo.franciscodlx.dev/healthz) at https://hablo.franciscodlx.dev/healthz"
