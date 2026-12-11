output "public_url" {
  value = "https://${local.hostname}"
}

# Read by deploy/deploy.sh --tunnel, which hands it to the server without printing it.
output "tunnel_token" {
  value     = data.cloudflare_zero_trust_tunnel_cloudflared_token.hablo.token
  sensitive = true
}
