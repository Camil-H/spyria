data "azurerm_client_config" "current" {}

locals {
  sizes = {
    small  = { cpu = 1.0, memory = "2Gi", database_sku = "GP_Standard_D2ds_v5", zero_cpu = 1.0, zero_memory = "2Gi" }
    medium = { cpu = 2.0, memory = "4Gi", database_sku = "GP_Standard_D4ds_v5", zero_cpu = 2.0, zero_memory = "4Gi" }
    large  = { cpu = 3.5, memory = "7Gi", database_sku = "GP_Standard_D8ds_v5", zero_cpu = 3.75, zero_memory = "7.5Gi" }
  }
  size          = local.sizes[var.size]
  app_names     = { server = "${var.name}-server", zero = "${var.name}-zero-cache", gateway = "${var.name}-gateway" }
  database_host = azurerm_postgresql_flexible_server.postgres.fqdn
}

resource "azurerm_resource_group" "main" {
  name     = var.name
  location = var.location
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
    host              = local.database_host
    port              = 5432
    user              = "spyria"
    ca_certificates   = file("${path.module}/database-ca.pem")
    replication_grant = "psql -c \"alter role spyria with replication\""
    spyria_name       = "spyria"
    gateway_name      = "bifrost"
  }
  server_url        = "https://${azurerm_container_app.server.ingress[0].fqdn}"
  zero_url          = "http://${local.app_names.zero}"
  gateway_url       = "http://${local.app_names.gateway}"
  zero_replica_file = "/data/spyria-replica.db"
  trusted_proxy     = "x-forwarded-for:1"
}

resource "azurerm_virtual_network" "main" {
  name                = var.name
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  address_space       = ["10.41.0.0/16"]
}

resource "azurerm_subnet" "apps" {
  name                 = "apps"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.41.0.0/23"]
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "database" {
  name                 = "database"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.41.4.0/24"]
  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "hosts" {
  name                 = "runtime-hosts"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.41.8.0/24"]
}

resource "azurerm_private_dns_zone" "database" {
  name                = "${var.name}.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "database" {
  name                  = "database"
  resource_group_name   = azurerm_resource_group.main.name
  private_dns_zone_name = azurerm_private_dns_zone.database.name
  virtual_network_id    = azurerm_virtual_network.main.id
}

resource "azurerm_postgresql_flexible_server" "postgres" {
  name                          = "${var.name}-${random_string.suffix.result}"
  resource_group_name           = azurerm_resource_group.main.name
  location                      = azurerm_resource_group.main.location
  version                       = "18"
  sku_name                      = local.size.database_sku
  storage_mb                    = 32768
  auto_grow_enabled             = true
  backup_retention_days         = 7
  administrator_login           = "spyria"
  administrator_password        = module.secrets.values.database_password
  delegated_subnet_id           = azurerm_subnet.database.id
  private_dns_zone_id           = azurerm_private_dns_zone.database.id
  public_network_access_enabled = false
  depends_on                    = [azurerm_private_dns_zone_virtual_network_link.database]
  lifecycle {
    ignore_changes = [zone, storage_mb]
  }
}

resource "azurerm_postgresql_flexible_server_configuration" "setting" {
  for_each  = { wal_level = "logical", ssl_min_protocol_version = "TLSv1.3" }
  name      = each.key
  server_id = azurerm_postgresql_flexible_server.postgres.id
  value     = each.value
}

resource "azurerm_postgresql_flexible_server_database" "spyria" {
  name      = "spyria"
  server_id = azurerm_postgresql_flexible_server.postgres.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

resource "random_string" "suffix" {
  length  = 6
  special = false
  upper   = false
}

resource "azurerm_management_lock" "postgres" {
  name       = "keep-the-database"
  scope      = azurerm_postgresql_flexible_server.postgres.id
  lock_level = "CanNotDelete"
  notes      = "Spyria's data: remove this lock deliberately before deleting the server"
}
