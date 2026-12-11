# ADR 0018 — Hablo owns its public entrance

- Status: accepted
- Date: 2026-12-11

## Context

The homelab's other projects are published by one Cloudflare Tunnel whose routes are declared in a
separate infrastructure repository. Publishing Hablo that way means a change outside this repository for
every new hostname, and a deploy that is not complete from here. Adding Hablo's route to that tunnel from
this repository is not an option: the infrastructure repository owns the tunnel's whole route list and
would remove it on its next apply.

## Decision

Hablo has **its own tunnel**, declared in `deploy/infra` (OpenTofu, Cloudflare provider 5):

- `cloudflare_zero_trust_tunnel_cloudflared` "hablo", remotely managed: one route,
  `hablo.franciscodlx.dev` → `http://app:7310`, then 404 for anything else.
- A proxied CNAME `hablo` → `<tunnel>.cfargotunnel.com`; Cloudflare serves the certificate.
- The connector is the `tunnel` service of Hablo's compose (`cloudflare/cloudflared`, pinned, read-only,
  no capabilities), in compose profile `tunnel`. It reaches the app by its compose name, so the app port
  stays bound to `127.0.0.1` for the deploy health check only.
- The tunnel token goes from the local OpenTofu state to `~/hablo/tunnel.env` on the server (mode 600)
  with `pnpm deploy:homelab --tunnel`, never printed and never in the app's environment.
- The Cloudflare API token stays in the shell (`CLOUDFLARE_API_TOKEN`, Tunnel: Edit + DNS: Edit), never
  in Hablo's `.env`, which `--sync-env` copies to the server.

Zone-wide settings (TLS mode, HTTPS redirects) remain with the domain's infrastructure repository.

## Consequences

- From a clean checkout: `pnpm infra:apply`, then `pnpm deploy:homelab --tunnel` publishes Hablo.
- The infrastructure repository must not declare `hablo` in its sites (noted there).
- Local OpenTofu state holds the tunnel secret: it is gitignored and should be backed up.
