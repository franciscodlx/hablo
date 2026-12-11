#!/usr/bin/env bash
# Hablo's own public entrance (ADR 0018): a Cloudflare Tunnel, its route and the DNS record, in deploy/infra.
#   deploy/infra.sh plan     # what would change (pnpm infra:plan)
#   deploy/infra.sh apply    # create or update it, after confirming (pnpm infra:apply)
# Needs CLOUDFLARE_API_TOKEN in the environment (Tunnel: Edit, DNS: Edit) and deploy/infra/terraform.tfvars
# (copy terraform.tfvars.example). Then hand the token to the server: pnpm deploy:homelab --tunnel
set -euo pipefail
cd "$(dirname "$0")/infra"
action=${1:-plan}
case "$action" in plan | apply) ;; *) echo "usage: $0 plan|apply"; exit 1 ;; esac
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "Set CLOUDFLARE_API_TOKEN (Tunnel: Edit, DNS: Edit)"; exit 1; }
[ -f terraform.tfvars ] || { echo "Copy deploy/infra/terraform.tfvars.example to terraform.tfvars"; exit 1; }
tofu init -input=false >/dev/null
tofu "$action"
