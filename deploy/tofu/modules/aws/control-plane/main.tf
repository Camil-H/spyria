data "aws_region" "current" {}
data "aws_partition" "current" {}
data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  sizes = {
    small  = { cpu = 512, memory = 1024, database_class = "db.t4g.small", zero_cpu = 1024, zero_memory = 2048 }
    medium = { cpu = 2048, memory = 4096, database_class = "db.t4g.medium", zero_cpu = 2048, zero_memory = 4096 }
    large  = { cpu = 4096, memory = 8192, database_class = "db.m7g.large", zero_cpu = 4096, zero_memory = 8192 }
  }
  size      = local.sizes[var.size]
  zones     = slice(data.aws_availability_zones.available.names, 0, 2)
  namespace = "${var.name}.internal"
}

module "secrets" {
  source = "../../shared/secrets"
}

module "settings" {
  source                           = "../../shared/settings"
  name                             = var.name
  hostname                         = var.hostname
  spyria_version                   = var.spyria_version
  images                           = var.images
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
  secrets                          = module.secrets.values
  database = {
    host              = aws_db_instance.postgres.address
    port              = aws_db_instance.postgres.port
    user              = "spyria"
    ca_certificates   = data.http.database_ca.response_body
    replication_grant = ""
    spyria_name       = "spyria"
    gateway_name      = "bifrost"
  }
  server_url        = "http://server.${local.namespace}:3000"
  zero_url          = "http://zero-cache.${local.namespace}:4848"
  gateway_url       = "http://gateway.${local.namespace}:8080"
  zero_replica_file = "/data/spyria-replica.db"
  trusted_proxy     = "x-forwarded-for:1"
}
