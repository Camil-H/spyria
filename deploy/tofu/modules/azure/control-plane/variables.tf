variable "name" {
  description = "Deployment name: prefixes every resource and the Docker objects of the runtime hosts"
  type        = string
  default     = "spyria"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,16}$", var.name))
    error_message = "The name takes lowercase letters, digits and dashes, from 2 to 17 characters, starting with a letter: some cloud resource names have short limits."
  }
}

variable "hostname" {
  description = "Public hostname of Spyria, for example spyria.example.com"
  type        = string
}

variable "spyria_version" {
  description = "Release of the published images, for example 1.2.0"
  type        = string
}

variable "images" {
  description = "Registry and namespace of the published images"
  type        = string
  default     = "ghcr.io/camil-h"
}

variable "google_client_id" {
  type    = string
  default = ""
}

variable "google_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}

variable "microsoft_client_id" {
  type    = string
  default = ""
}

variable "microsoft_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}

variable "oidc_issuer" {
  description = "Issuer of an OIDC app people sign in to their account with, besides Google and Microsoft"
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  type    = string
  default = ""
}

variable "oidc_client_secret" {
  type      = string
  default   = ""
  sensitive = true
  validation {
    condition     = length(toset([var.oidc_issuer == "", var.oidc_client_id == "", nonsensitive(var.oidc_client_secret == "")])) == 1
    error_message = "Set oidc_issuer, oidc_client_id and oidc_client_secret together or not at all: the server refuses to start otherwise."
  }
}

variable "organizations" {
  description = "one: this Spyria holds a single workspace, the one its setup link creates; several: each organization gets its own workspace from spyria workspace-link"
  type        = string
  default     = "several"
  validation {
    condition     = contains(["one", "several"], var.organizations)
    error_message = "organizations is one or several."
  }
}

variable "billing" {
  description = "off: every workspace has every feature and no limit; stripe: Spyria sells the Starter and Team plans to each organization through Stripe, which needs organizations = several"
  type        = string
  default     = "off"
  validation {
    condition     = contains(["off", "stripe"], var.billing)
    error_message = "billing is off or stripe."
  }
  validation {
    condition     = var.billing != "stripe" || var.organizations == "several"
    error_message = "billing = stripe sells a plan to each organization, so it needs organizations = several: the server refuses to start otherwise."
  }
}

variable "stripe_team_monthly_lookup_key" {
  description = "With billing = stripe, the lookup key of the monthly Team price in Stripe"
  type        = string
  default     = ""
}

variable "stripe_team_yearly_lookup_key" {
  description = "With billing = stripe, the lookup key of the yearly Team price in Stripe"
  type        = string
  default     = ""
}

variable "stripe_runtime_small_lookup_key" {
  description = "With billing = stripe, the lookup key of the monthly metered price of an hour of a small runtime in Stripe"
  type        = string
  default     = ""
}

variable "stripe_runtime_medium_lookup_key" {
  description = "With billing = stripe, the lookup key of the monthly metered price of an hour of a medium runtime in Stripe"
  type        = string
  default     = ""
}

variable "stripe_runtime_large_lookup_key" {
  description = "With billing = stripe, the lookup key of the monthly metered price of an hour of a large runtime in Stripe"
  type        = string
  default     = ""
}

variable "runtime_hours_small" {
  description = "With billing = stripe, the hours of a small runtime a Team workspace includes each month, such as 40 or 7.5"
  type        = string
  default     = ""
  validation {
    condition     = var.runtime_hours_small == "" || can(regex("^[0-9]+([.][0-9]+)?$", var.runtime_hours_small))
    error_message = "runtime_hours_small is a number of hours from 0, such as 40 or 7.5."
  }
}

variable "runtime_hours_medium" {
  description = "With billing = stripe, the hours of a medium runtime a Team workspace includes each month, such as 40 or 7.5"
  type        = string
  default     = ""
  validation {
    condition     = var.runtime_hours_medium == "" || can(regex("^[0-9]+([.][0-9]+)?$", var.runtime_hours_medium))
    error_message = "runtime_hours_medium is a number of hours from 0, such as 40 or 7.5."
  }
}

variable "runtime_hours_large" {
  description = "With billing = stripe, the hours of a large runtime a Team workspace includes each month, such as 40 or 7.5"
  type        = string
  default     = ""
  validation {
    condition     = var.runtime_hours_large == "" || can(regex("^[0-9]+([.][0-9]+)?$", var.runtime_hours_large))
    error_message = "runtime_hours_large is a number of hours from 0, such as 40 or 7.5."
  }
}

variable "runtime_trial_days" {
  description = "With billing = stripe, the days of the monthly hours of each size the Team trial includes, a whole number from 0; empty gives 7"
  type        = string
  default     = ""
  validation {
    condition     = var.runtime_trial_days == "" || can(regex("^[0-9]+$", var.runtime_trial_days))
    error_message = "runtime_trial_days is a whole number of days from 0, such as 7."
  }
}

variable "enterprise_url" {
  description = "Where members ask about the Enterprise plan, an https URL or a mailto: address; empty gives none"
  type        = string
  default     = ""
  validation {
    condition     = var.enterprise_url == "" || can(regex("^(https://[^/?#\\s]+([/?#]\\S*)?|mailto:[^@\\s]+@[^@\\s?]+(\\?\\S*)?)$", var.enterprise_url))
    error_message = "enterprise_url is an https URL or a mailto: address, such as mailto:sales@example.com."
  }
}

variable "terms_url" {
  description = "The Terms of Service a person accepts to create a free workspace, an https URL; empty asks for none. Set it with privacy_url"
  type        = string
  default     = ""
  validation {
    condition     = var.terms_url == "" || can(regex("^https://[^/?#\\s]+([/?#]\\S*)?$", var.terms_url))
    error_message = "terms_url is an https URL, such as https://example.com/terms."
  }
}

variable "privacy_url" {
  description = "The Privacy Policy a person accepts to create a free workspace, an https URL; empty asks for none. Set it with terms_url"
  type        = string
  default     = ""
  validation {
    condition     = var.privacy_url == "" || can(regex("^https://[^/?#\\s]+([/?#]\\S*)?$", var.privacy_url))
    error_message = "privacy_url is an https URL, such as https://example.com/privacy."
  }
  validation {
    condition     = (var.terms_url == "") == (var.privacy_url == "")
    error_message = "Set both terms_url and privacy_url, or neither: free workspaces ask to accept both."
  }
}

variable "stripe_webhook_secret" {
  description = "With billing = stripe, the signing secret (whsec_) of the Stripe webhook endpoint at https://<hostname>/api/billing/webhook"
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_secret_key" {
  description = "With billing = stripe, the secret key (sk_ or rk_) of the Stripe account"
  type        = string
  default     = ""
  sensitive   = true
  validation {
    condition     = var.billing != "stripe" || (nonsensitive(var.stripe_secret_key != "") && nonsensitive(var.stripe_webhook_secret != "") && var.stripe_team_monthly_lookup_key != "" && var.stripe_team_yearly_lookup_key != "" && var.stripe_runtime_small_lookup_key != "" && var.stripe_runtime_medium_lookup_key != "" && var.stripe_runtime_large_lookup_key != "" && var.runtime_hours_small != "" && var.runtime_hours_medium != "" && var.runtime_hours_large != "")
    error_message = "billing = stripe needs stripe_secret_key, stripe_webhook_secret, the lookup keys stripe_team_monthly_lookup_key, stripe_team_yearly_lookup_key, stripe_runtime_small_lookup_key, stripe_runtime_medium_lookup_key and stripe_runtime_large_lookup_key, and runtime_hours_small, runtime_hours_medium and runtime_hours_large: the server refuses to start otherwise."
  }
}

variable "mail_from" {
  description = "From address of Spyria's emails, for example Spyria <no-reply@example.com>; with smtp_url, Spyria emails external guests a sign-in code"
  type        = string
  default     = ""
}

variable "smtp_url" {
  description = "smtp:// or smtps:// URL of the SMTP service Spyria sends email through, with its login"
  type        = string
  default     = ""
  sensitive   = true
  validation {
    condition     = (var.mail_from == "") == nonsensitive(var.smtp_url == "") && (nonsensitive(var.smtp_url == "") || nonsensitive(can(regex("^smtps?://", var.smtp_url))))
    error_message = "Set mail_from and smtp_url together or not at all, with an smtp:// or smtps:// URL: the server refuses to start otherwise."
  }
}

variable "size" {
  description = "small, medium or large: the CPU and memory of the server and zero-cache, and the database's class"
  type        = string
  default     = "small"
  validation {
    condition     = contains(["small", "medium", "large"], var.size)
    error_message = "size is small, medium or large."
  }
}

variable "location" {
  description = "Azure region"
  type        = string
  default     = "westeurope"
}

variable "binds_hostname" {
  description = "Binds the hostname with a managed certificate. Apply once with false, create the dns_records, then apply with true and run the certificate_command"
  type        = bool
  default     = false
}

variable "secret_admin_object_ids" {
  description = "Object ids of every account that applies this configuration, yours included, such as another admin or a CI service principal, which read its Key Vault secrets when they plan; empty grants the account applying alone"
  type        = list(string)
  default     = []
}

variable "upgrade" {
  description = "Where spyria setup keeps the OpenTofu state, and the root variables the upgrade job applies again with a newer spyria_version; null leaves the upgrade job out, so Spyria upgrades only from spyria setup"
  type = object({
    backend   = map(string)
    variables = map(string)
  })
  default = null
}

variable "created_hosts" {
  description = "How many runtime hosts each workspace may create with Create a host, as VMs of this subscription in the resource group <name>-created-hosts; at 0 no workspace creates another, and the server still manages those already created. Only with the upgrade job: without it the server holds no rights over VMs"
  type        = number
  default     = 1
  validation {
    condition     = var.created_hosts >= 0 && floor(var.created_hosts) == var.created_hosts
    error_message = "created_hosts is a whole number, 0 or more."
  }
}
