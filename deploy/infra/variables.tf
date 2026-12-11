variable "account_id" {
  description = "Cloudflare account ID (dashboard → any domain → right column, 'Account ID')."
  type        = string
}

variable "domain" {
  description = "Zone that already exists in Cloudflare."
  type        = string
  default     = "franciscodlx.dev"
}

variable "subdomain" {
  description = "One level only, so Universal SSL covers it."
  type        = string
  default     = "hablo"

  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.subdomain))
    error_message = "Use a single-level subdomain (letters, digits, hyphens)."
  }
}

variable "tunnel_name" {
  description = "Name of Hablo's own tunnel."
  type        = string
  default     = "hablo"
}
