terraform {
  required_version = ">= 1.8"
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 4.0" }
  }
}

variable "subscription_id" { type = string }
variable "location" {
  type    = string
  default = "westeurope"
}
variable "hostname" { type = string }
variable "spyria_version" { type = string }
variable "binds_hostname" {
  type    = bool
  default = false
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
  type    = string
  default = ""
}
variable "oidc_client_id" {
  type    = string
  default = ""
}
variable "oidc_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}
variable "organizations" {
  type    = string
  default = "several"
}
variable "mail_from" {
  type    = string
  default = ""
}
variable "smtp_url" {
  type      = string
  default   = ""
  sensitive = true
}
variable "billing" {
  type    = string
  default = "off"
}
variable "stripe_secret_key" {
  type      = string
  default   = ""
  sensitive = true
}
variable "stripe_webhook_secret" {
  type      = string
  default   = ""
  sensitive = true
}
variable "stripe_team_monthly_lookup_key" {
  type    = string
  default = ""
}
variable "stripe_team_yearly_lookup_key" {
  type    = string
  default = ""
}
variable "stripe_runtime_small_lookup_key" {
  type    = string
  default = ""
}
variable "stripe_runtime_medium_lookup_key" {
  type    = string
  default = ""
}
variable "stripe_runtime_large_lookup_key" {
  type    = string
  default = ""
}
variable "runtime_hours_small" {
  type    = string
  default = ""
}
variable "runtime_hours_medium" {
  type    = string
  default = ""
}
variable "runtime_hours_large" {
  type    = string
  default = ""
}
variable "runtime_trial_days" {
  type    = string
  default = ""
}
variable "enterprise_url" {
  type    = string
  default = ""
}
variable "terms_url" {
  type    = string
  default = ""
}
variable "privacy_url" {
  type    = string
  default = ""
}
variable "secret_admin_object_ids" {
  type    = list(string)
  default = []
}
variable "size" {
  type    = string
  default = "small"
}
variable "runtime_host_vm_size" {
  type    = string
  default = ""
}
variable "created_hosts" {
  description = "How many runtime hosts each workspace may create; 0 turns it off. Only with the upgrade job, so only with a state_backend"
  type        = number
  default     = 1
}

variable "state_backend" {
  description = "Where spyria setup keeps the OpenTofu state, as JSON, so the upgrade job applies the same state; empty leaves the job out"
  type        = string
  default     = ""
}
provider "azurerm" {
  features {}
  subscription_id                = var.subscription_id
  resource_providers_to_register = ["Microsoft.Logic"]
}

module "control_plane" {
  source                           = "../../modules/azure/control-plane"
  hostname                         = var.hostname
  spyria_version                   = var.spyria_version
  location                         = var.location
  binds_hostname                   = var.binds_hostname
  google_client_id                 = var.google_client_id
  google_client_secret             = var.google_client_secret
  microsoft_client_id              = var.microsoft_client_id
  microsoft_client_secret          = var.microsoft_client_secret
  oidc_issuer                      = var.oidc_issuer
  oidc_client_id                   = var.oidc_client_id
  oidc_client_secret               = var.oidc_client_secret
  smtp_url                         = var.smtp_url
  mail_from                        = var.mail_from
  organizations                    = var.organizations
  billing                          = var.billing
  stripe_secret_key                = var.stripe_secret_key
  stripe_webhook_secret            = var.stripe_webhook_secret
  stripe_team_monthly_lookup_key   = var.stripe_team_monthly_lookup_key
  stripe_team_yearly_lookup_key    = var.stripe_team_yearly_lookup_key
  stripe_runtime_small_lookup_key  = var.stripe_runtime_small_lookup_key
  stripe_runtime_medium_lookup_key = var.stripe_runtime_medium_lookup_key
  stripe_runtime_large_lookup_key  = var.stripe_runtime_large_lookup_key
  runtime_hours_small              = var.runtime_hours_small
  runtime_hours_medium             = var.runtime_hours_medium
  runtime_hours_large              = var.runtime_hours_large
  runtime_trial_days               = var.runtime_trial_days
  enterprise_url                   = var.enterprise_url
  terms_url                        = var.terms_url
  privacy_url                      = var.privacy_url
  secret_admin_object_ids          = var.secret_admin_object_ids
  size                             = var.size
  created_hosts                    = var.created_hosts
  upgrade = var.state_backend == "" ? null : {
    backend = jsondecode(var.state_backend)
    variables = {
      subscription_id                  = var.subscription_id
      location                         = var.location
      hostname                         = var.hostname
      google_client_id                 = var.google_client_id
      microsoft_client_id              = var.microsoft_client_id
      oidc_issuer                      = var.oidc_issuer
      oidc_client_id                   = var.oidc_client_id
      mail_from                        = var.mail_from
      organizations                    = var.organizations
      billing                          = var.billing
      stripe_team_monthly_lookup_key   = var.stripe_team_monthly_lookup_key
      stripe_team_yearly_lookup_key    = var.stripe_team_yearly_lookup_key
      stripe_runtime_small_lookup_key  = var.stripe_runtime_small_lookup_key
      stripe_runtime_medium_lookup_key = var.stripe_runtime_medium_lookup_key
      stripe_runtime_large_lookup_key  = var.stripe_runtime_large_lookup_key
      runtime_hours_small              = var.runtime_hours_small
      runtime_hours_medium             = var.runtime_hours_medium
      runtime_hours_large              = var.runtime_hours_large
      runtime_trial_days               = var.runtime_trial_days
      enterprise_url                   = var.enterprise_url
      terms_url                        = var.terms_url
      privacy_url                      = var.privacy_url
      size                             = var.size
      state_backend                    = var.state_backend
      secret_admin_object_ids          = jsonencode(var.secret_admin_object_ids)
      binds_hostname                   = tostring(var.binds_hostname)
      created_hosts                    = tostring(var.created_hosts)
    }
  }
}

module "runtime_host" {
  source              = "../../modules/azure/runtime-host"
  claim_url           = module.control_plane.install_host_claim_url
  host_image          = module.control_plane.host_image
  subnet_id           = module.control_plane.runtime_host_subnet_id
  resource_group_name = module.control_plane.resource_group_name
  location            = var.location
  size                = var.size
  vm_size             = var.runtime_host_vm_size
}

output "origin_url" { value = module.control_plane.origin_url }
output "dns_records" { value = module.control_plane.dns_records }
output "certificate_command" { value = module.control_plane.certificate_command }
output "setup_link" {
  value     = module.control_plane.setup_link
  sensitive = true
}
output "workspace_link_key" {
  value     = module.control_plane.workspace_link_key
  sensitive = true
}
output "runtime_host_access_command" { value = module.runtime_host.host_access_command }
output "spyria_version" { value = var.spyria_version }
