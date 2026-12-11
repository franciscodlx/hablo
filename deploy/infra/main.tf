# Hablo publishes itself (ADR 0018): its own Cloudflare Tunnel, its own route and its own DNS record.
# The tunnel's connector runs in Hablo's compose (service `tunnel`), so the route points at the app
# container by its compose name. Nothing listens on the server's network.

data "cloudflare_zone" "this" {
  filter = {
    name = var.domain
  }
}

locals {
  hostname = "${var.subdomain}.${var.domain}"
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "hablo" {
  account_id = var.account_id
  name       = var.tunnel_name
  # Routes are managed here ("remotely managed"): the connector only needs the token.
  config_src = "cloudflare"
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "hablo" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.hablo.id
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "hablo" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.hablo.id

  config = {
    ingress = [
      # Webhooks, the web app, the live view (SSE) and the ConversationRelay WebSocket.
      { hostname = local.hostname, service = "http://app:7310" },
      { service = "http_status:404" },
    ]
  }
}

# Proxied CNAME to the tunnel: Cloudflare serves the certificate (Universal SSL).
resource "cloudflare_dns_record" "hablo" {
  zone_id = data.cloudflare_zone.this.zone_id
  name    = local.hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.hablo.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
  comment = "tofu: hablo repo (deploy/infra)"
}
