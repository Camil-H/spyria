terraform {
  required_version = ">= 1.8"
}

variable "name" { type = string }
variable "hostname" { type = string }
variable "spyria_version" { type = string }
variable "images" { type = string }
variable "google_client_id" { type = string }
variable "google_client_secret" {
  type      = string
  sensitive = true
}
variable "microsoft_client_id" { type = string }
variable "microsoft_client_secret" {
  type      = string
  sensitive = true
}
variable "oidc_issuer" { type = string }
variable "oidc_client_id" { type = string }
variable "oidc_client_secret" {
  type      = string
  sensitive = true
}
variable "smtp_url" {
  type      = string
  sensitive = true
}
variable "mail_from" { type = string }
variable "organizations" { type = string }
variable "billing" { type = string }
variable "stripe_secret_key" {
  type      = string
  sensitive = true
}
variable "stripe_webhook_secret" {
  type      = string
  sensitive = true
}
variable "stripe_team_monthly_lookup_key" { type = string }
variable "stripe_team_yearly_lookup_key" { type = string }
variable "stripe_runtime_small_lookup_key" { type = string }
variable "stripe_runtime_medium_lookup_key" { type = string }
variable "stripe_runtime_large_lookup_key" { type = string }
variable "runtime_hours_small" { type = string }
variable "runtime_hours_medium" { type = string }
variable "runtime_hours_large" { type = string }
variable "runtime_trial_days" { type = string }
variable "enterprise_url" { type = string }
variable "terms_url" { type = string }
variable "privacy_url" { type = string }
variable "secrets" {
  type      = map(string)
  sensitive = true
}
variable "database" {
  description = "Where the managed Postgres answers, under a name its certificate carries, the CA certificates its certificate chains to, and the statement that lets the admin role replicate where the cloud needs one"
  type = object({
    host              = string
    port              = number
    user              = string
    ca_certificates   = string
    replication_grant = string
    spyria_name       = string
    gateway_name      = string
  })
}
variable "server_url" {
  description = "How zero-cache reaches the server inside the cloud network"
  type        = string
}
variable "zero_url" {
  description = "How the server reaches zero-cache inside the cloud network"
  type        = string
}
variable "gateway_url" {
  description = "How the server reaches the gateway inside the cloud network"
  type        = string
}
variable "zero_replica_file" { type = string }
variable "trusted_proxy" {
  description = "How the server finds the client address behind the cloud's load balancer, for example x-forwarded-for:1"
  type        = string
}

locals {
  origin                = "https://${var.hostname}"
  database_url          = "postgres://${var.database.user}:${var.secrets.database_password}@${var.database.host}:${var.database.port}/${var.database.spyria_name}?sslmode=verify-full"
  database_ca_directory = "/database-ca"
  database_ca_file      = "${local.database_ca_directory}/ca.pem"
  write_database_ca     = "printf '%s\\n' \"$SPYRIA_DATABASE_CA\" > ${local.database_ca_file}"
  gateway_store = {
    host           = var.database.host
    port           = tostring(var.database.port)
    user           = "bifrost"
    password       = "env.BIFROST_DB_PASSWORD"
    db_name        = var.database.gateway_name
    ssl_mode       = "verify-full"
    max_open_conns = 10
    max_idle_conns = 2
  }
  zero_publication = "spyria_zero"
  zero_ready_query = "select 1 from pg_publication where pubname = '${local.zero_publication}' and ((select rolreplication from pg_roles where rolname = current_user) or exists (select 1 from pg_roles where rolname = 'rds_replication' and pg_has_role(current_user, oid, 'member')))"
}

output "origin_url" { value = local.origin }

output "server_image" { value = "${var.images}/spyria-server:${var.spyria_version}" }

output "host_image" { value = "${var.images}/spyria-host:${var.spyria_version}" }

output "zero_image" { value = "rocicorp/zero:1.9.0@sha256:f80683bf3ddf08be26c68ddd94589fada29a0b8a4597668b090006c09041d4cd" }

output "gateway_image" { value = "maximhq/bifrost:v2.9.2@sha256:1d0a243bf1d1c3e52c4673e0b8a0fca937774c3172e46023d1b5865cde76352e" }

output "postgres_client_image" { value = "postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579" }

output "server_environment" {
  value = {
    SPYRIA_DEPLOYMENT                       = var.name
    SPYRIA_AUTH_MODE                        = "sso"
    SPYRIA_APP_ORIGIN                       = local.origin
    SPYRIA_OIDC_REDIRECT_URI                = "${local.origin}/auth/callback"
    SPYRIA_TRUSTED_PROXY                    = var.trusted_proxy
    SPYRIA_GATEWAY_URL                      = var.gateway_url
    SPYRIA_ZERO_URL                         = var.zero_url
    SPYRIA_GOOGLE_CLIENT_ID                 = var.google_client_id
    SPYRIA_MICROSOFT_CLIENT_ID              = var.microsoft_client_id
    SPYRIA_OIDC_ISSUER                      = var.oidc_issuer
    SPYRIA_OIDC_CLIENT_ID                   = var.oidc_client_id
    SPYRIA_MAIL_FROM                        = var.mail_from
    SPYRIA_ORGANIZATIONS                    = var.organizations
    SPYRIA_BILLING                          = var.billing
    SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY   = var.stripe_team_monthly_lookup_key
    SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY    = var.stripe_team_yearly_lookup_key
    SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY  = var.stripe_runtime_small_lookup_key
    SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY = var.stripe_runtime_medium_lookup_key
    SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY  = var.stripe_runtime_large_lookup_key
    SPYRIA_RUNTIME_HOURS_SMALL              = var.runtime_hours_small
    SPYRIA_RUNTIME_HOURS_MEDIUM             = var.runtime_hours_medium
    SPYRIA_RUNTIME_HOURS_LARGE              = var.runtime_hours_large
    SPYRIA_RUNTIME_TRIAL_DAYS               = var.runtime_trial_days
    SPYRIA_ENTERPRISE_URL                   = var.enterprise_url
    SPYRIA_TERMS_URL                        = var.terms_url
    SPYRIA_PRIVACY_URL                      = var.privacy_url
    DATABASE_POOL_MAX                       = "20"
    DATABASE_IDLE_TIMEOUT_SECONDS           = "60"
    DATABASE_MAX_LIFETIME_SECONDS           = "1800"
    DATABASE_APPLICATION_NAME               = "spyria-server"
    NODE_EXTRA_CA_CERTS                     = local.database_ca_file
  }
}

output "server_secrets" {
  sensitive = true
  value = {
    DATABASE_URL                   = local.database_url
    SPYRIA_TOKEN_SECRET            = var.secrets.token_secret
    SPYRIA_SECRETS_KEY             = var.secrets.secrets_key
    SPYRIA_SETUP_TOKEN             = var.secrets.setup_token
    SPYRIA_INSTALL_HOST_TOKEN      = var.secrets.install_host_token
    SPYRIA_GATEWAY_ADMIN_USER      = var.secrets.gateway_admin_user
    SPYRIA_GATEWAY_ADMIN_PASSWORD  = var.secrets.gateway_admin_password
    SPYRIA_GOOGLE_CLIENT_SECRET    = var.google_client_secret
    SPYRIA_MICROSOFT_CLIENT_SECRET = var.microsoft_client_secret
    SPYRIA_OIDC_CLIENT_SECRET      = var.oidc_client_secret
    SPYRIA_SMTP_URL                = var.smtp_url
    SPYRIA_STRIPE_SECRET_KEY       = var.stripe_secret_key
    SPYRIA_STRIPE_WEBHOOK_SECRET   = var.stripe_webhook_secret
  }
}

output "database_ca_directory" {
  description = "Where every container finds the database CA certificates, on a volume of its task that the first container to start writes"
  value       = local.database_ca_directory
}

output "database_ca_environment" {
  description = "For the container that writes the database CA certificates"
  value       = { SPYRIA_DATABASE_CA = var.database.ca_certificates }
}

output "database_ca_command" {
  description = "Writes the database CA certificates, in the postgres client image, for a task whose other containers run as a user that cannot write the volume"
  value       = ["sh", "-ec", local.write_database_ca]
}

output "migrate_command" { value = ["bun", "run", "--cwd", "packages/db", "migrate"] }

output "migrate_environment" {
  value = { NODE_EXTRA_CA_CERTS = local.database_ca_file, SPYRIA_BILLING = var.billing }
}

output "zero_environment" {
  value = {
    ZERO_APP_ID             = "spyria"
    ZERO_APP_PUBLICATIONS   = local.zero_publication
    ZERO_UPSTREAM_MAX_CONNS = "20"
    ZERO_CVR_MAX_CONNS      = "30"
    ZERO_CHANGE_MAX_CONNS   = "5"
    ZERO_QUERY_URL          = "${var.server_url}/api/query"
    ZERO_MUTATE_URL         = "${var.server_url}/api/mutate"
    ZERO_PORT               = "4848"
    ZERO_REPLICA_FILE       = var.zero_replica_file
    ZERO_ENABLE_TELEMETRY   = "false"
    ZERO_LOG_LEVEL          = "warn"
    NODE_EXTRA_CA_CERTS     = local.database_ca_file
  }
}

output "zero_secrets" {
  sensitive = true
  value = {
    ZERO_UPSTREAM_DB    = local.database_url
    ZERO_ADMIN_PASSWORD = var.secrets.zero_admin_password
  }
}

output "gateway_environment" {
  value = {
    SPYRIA_GATEWAY_OAUTH_BASE = "${local.origin}/gateway-oauth"
    PGSSLROOTCERT             = local.database_ca_file
    LOG_LEVEL                 = "warn"
    BIFROST_CONFIG = jsonencode(merge(jsondecode(file("${path.module}/bifrost.json")), {
      config_store = { enabled = true, type = "postgres", config = local.gateway_store }
      logs_store   = { enabled = true, type = "postgres", config = local.gateway_store }
    }))
  }
}

output "gateway_secrets" {
  sensitive = true
  value = {
    BIFROST_ENCRYPTION_KEY = var.secrets.gateway_encryption_key
    BIFROST_SETUP_TOKEN    = var.secrets.gateway_setup_token
    BIFROST_ADMIN_USER     = var.secrets.gateway_admin_user
    BIFROST_ADMIN_PASSWORD = var.secrets.gateway_admin_password
    BIFROST_DB_PASSWORD    = var.secrets.gateway_database_password
    PGPASSWORD             = var.secrets.database_password
  }
}

output "gateway_config_command" {
  description = "Writes the database CA certificates and the gateway configuration from BIFROST_CONFIG, then creates its role and database once, in the managed Postgres, and lets the role create its tables in the public schema, which the database owner lacks on Azure"
  value = [
    "sh",
    "-ec",
    join("\n", [
      local.write_database_ca,
      "printf '%s' \"$BIFROST_CONFIG\" > /app/data/config.json",
      "export PGHOST=${var.database.host} PGPORT=${var.database.port} PGUSER=${var.database.user} PGDATABASE=${var.database.spyria_name} PGSSLMODE=verify-full PGSSLROOTCERT=${local.database_ca_file}",
      "psql -tAc \"select 1 from pg_roles where rolname = 'bifrost'\" | grep -q 1 || psql -c \"create role bifrost login password '$BIFROST_DB_PASSWORD'\"",
      "psql -c \"grant bifrost to current_user\"",
      var.database.replication_grant,
      "psql -tAc \"select 1 from pg_database where datname = '${var.database.gateway_name}'\" | grep -q 1 || psql -c \"create database ${var.database.gateway_name} owner bifrost template template0 encoding 'UTF8'\"",
      "psql -d ${var.database.gateway_name} -c \"grant usage, create on schema public to bifrost\"",
    ]),
  ]
}

output "setup_link" {
  sensitive = true
  value     = "${local.origin}/?setup=${var.secrets.setup_token}"
}

output "workspace_link_key" {
  description = "Signs the links that create a workspace each, printed by spyria workspace-link"
  sensitive   = true
  value       = sha512("${var.secrets.token_secret}:workspace-link")
}

output "install_host_claim_url" {
  description = "The claim URL a runtime host pairs with the first workspace through, once"
  sensitive   = true
  value       = "${local.origin}/h/${var.secrets.install_host_token}"
}

output "gateway_config_script" {
  description = "Bun script for the clouds without init containers: writes the database CA certificates and the gateway configuration, creates the gateway's role and database, then answers on port 9000 so the containers that depend on it start after it"
  value       = <<-SCRIPT
    await Bun.write('${local.database_ca_file}', `$${process.env.SPYRIA_DATABASE_CA}\n`)
    await Bun.write('/app/data/config.json', process.env.BIFROST_CONFIG)
    const sql = new Bun.SQL(`$${process.env.DATABASE_URL}&sslrootcert=${local.database_ca_file}`)
    const password = process.env.BIFROST_DB_PASSWORD
    if (!/^[A-Za-z0-9]+$/.test(password)) throw new Error('The gateway database password takes letters and digits only')
    if ((await sql`select 1 from pg_roles where rolname = 'bifrost'`).length === 0)
      await sql.unsafe(`create role bifrost login password '$${password}'`)
    await sql.unsafe('grant bifrost to current_user')
    ${var.database.replication_grant == "" ? "" : "await sql.unsafe('alter role current_user with replication')"}
    if ((await sql`select 1 from pg_database where datname = '${var.database.gateway_name}'`).length === 0)
      await sql.unsafe(`create database ${var.database.gateway_name} owner bifrost template template0 encoding 'UTF8'`)
    await sql.end()
    Bun.serve({ port: 9000, fetch: () => new Response('configured') })
  SCRIPT
}

output "zero_wait_command" {
  description = "Writes the database CA certificates, then waits up to 10 minutes until the migrations created zero-cache's publication and its role may replicate, for the clouds that start zero-cache apart from the server"
  value = [
    "sh",
    "-ec",
    join("\n", [
      local.write_database_ca,
      "export PGSSLROOTCERT=${local.database_ca_file}",
      "for attempt in $(seq 1 300); do",
      "  psql \"$ZERO_UPSTREAM_DB\" -tAc \"${local.zero_ready_query}\" 2>/dev/null | grep -q 1 && exit 0",
      "  sleep 2",
      "done",
      "psql \"$ZERO_UPSTREAM_DB\" -tAc \"${local.zero_ready_query}\" >&2 || true",
      "echo 'zero-cache waited 10 minutes for the publication ${local.zero_publication} and the replication right' >&2",
      "exit 1",
    ]),
  ]
}

output "server_command" {
  description = "Runs the migrations, then the server, for the clouds without init containers"
  value       = ["sh", "-c", "bun run --cwd packages/db migrate && exec bun apps/server/src/index.ts"]
}

output "updater_image" { value = "${var.images}/spyria-updater:${var.spyria_version}" }
