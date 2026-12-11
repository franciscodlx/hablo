terraform {
  # OpenTofu (`brew install opentofu`) or Terraform >= 1.6.
  required_version = ">= 1.6"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }

  # Local state (gitignored). It holds the tunnel secret: keep a copy outside the repo.
}

# The API token comes from the CLOUDFLARE_API_TOKEN environment variable, never from a file in the repo.
# Permissions: Account › Cloudflare Tunnel › Edit, and Zone › DNS › Edit on the domain.
provider "cloudflare" {}
