mock_provider "time" {}

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001", object_id = "00000000-0000-0000-0000-000000000002", subscription_id = "00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria" }
  }
  mock_resource "azurerm_virtual_network" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Network/virtualNetworks/spyria" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Network/virtualNetworks/spyria/subnets/apps" }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Network/privateDnsZones/spyria.private.postgres.database.azure.com" }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = {
      id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.DBforPostgreSQL/flexibleServers/spyria-abc"
      fqdn = "spyria-abc.private.postgres.database.azure.com"
    }
  }
  mock_resource "azurerm_key_vault" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.KeyVault/vaults/spyria-abc" }
  }
  mock_resource "azurerm_key_vault_secret" {
    defaults = { versionless_id = "https://spyria-abc.vault.azure.net/secrets/setting" }
  }
  mock_resource "azurerm_container_app_job" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.App/jobs/spyria-upgrade" }
  }
  mock_resource "azurerm_logic_app_workflow" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Logic/workflows/spyria-upgrade" }
  }
  mock_resource "azurerm_logic_app_trigger_http_request" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Logic/workflows/spyria-upgrade/triggers/upgrade-requested" }
  }
  mock_resource "azurerm_logic_app_action_custom" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Logic/workflows/spyria-upgrade/actions/start-upgrade-job" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.ManagedIdentity/userAssignedIdentities/spyria-apps"
      principal_id = "00000000-0000-0000-0000-000000000003"
      client_id    = "00000000-0000-0000-0000-000000000004"
    }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.Network/networkSecurityGroups/spyria-created-hosts" }
  }
  mock_resource "azurerm_role_definition" {
    defaults = { role_definition_resource_id = "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000010" }
  }
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.OperationalInsights/workspaces/spyria" }
  }
  mock_resource "azurerm_role_assignment" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-000000000009" }
  }
  mock_resource "azurerm_container_app_environment" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.App/managedEnvironments/spyria" }
  }
  mock_resource "azurerm_container_app" {
    defaults = {
      id                            = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.App/containerApps/spyria-server"
      custom_domain_verification_id = "VERIFICATION"
    }
  }
  mock_resource "azurerm_container_app_environment_managed_certificate" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.App/managedEnvironments/spyria/managedCertificates/spyria-example-com" }
  }
}

variables {
  hostname           = "spyria.example.com"
  spyria_version     = "1.2.0"
  oidc_issuer        = "https://login.example.com"
  oidc_client_id     = "spyria"
  oidc_client_secret = "oidc-secret"
}

run "the_control_plane_runs_one_server_with_public_ingress_and_keeps_the_rest_internal" {
  command = apply
  variables {
    binds_hostname = true
  }
  assert {
    condition     = azurerm_container_app.server.template[0].min_replicas == 1 && azurerm_container_app.server.template[0].max_replicas == 1
    error_message = "Exactly one server replica runs"
  }
  assert {
    condition     = azurerm_container_app.server.ingress[0].external_enabled && !azurerm_container_app.gateway.ingress[0].external_enabled && !azurerm_container_app.zero.ingress[0].external_enabled
    error_message = "Only the server is public: the gateway and zero-cache answer inside the environment"
  }
  assert {
    condition     = azurerm_postgresql_flexible_server_configuration.setting["wal_level"].value == "logical" && !contains(keys(azurerm_postgresql_flexible_server_configuration.setting), "max_slot_wal_keep_size") && azurerm_postgresql_flexible_server.postgres.version == "18" && !azurerm_postgresql_flexible_server.postgres.public_network_access_enabled
    error_message = "Postgres 18 with logical replication, reachable from the network alone"
  }
  assert {
    condition     = azurerm_postgresql_flexible_server_configuration.setting["ssl_min_protocol_version"].value == "TLSv1.3"
    error_message = "Postgres accepts TLS 1.3 connections only"
  }
  assert {
    condition     = azurerm_management_lock.postgres.lock_level == "CanNotDelete"
    error_message = "The database cannot be deleted by accident"
  }
  assert {
    condition     = azurerm_container_app.zero.template[0].volume[0].storage_type == "EmptyDir"
    error_message = "zero-cache keeps its replica on local storage"
  }
  assert {
    condition     = azurerm_container_app.zero.template[0].init_container[0].name == "wait-for-database" && azurerm_container_app.zero.template[0].init_container[0].env[0].name == "ZERO_UPSTREAM_DB" && strcontains(join(" ", azurerm_container_app.zero.template[0].init_container[0].command), "pg_publication where pubname = 'spyria_zero'")
    error_message = "zero-cache starts only once the server's migrations created its publication and the gateway's configuration granted replication, since each runs in its own app"
  }
  assert {
    condition     = strcontains(join(" ", azurerm_container_app.gateway.template[0].init_container[0].command), "psql -d bifrost -c \"grant usage, create on schema public to bifrost\"")
    error_message = "The gateway's role may create its tables in its database, since on Azure owning the database does not let it create in the public schema"
  }
  assert {
    condition     = module.settings.zero_environment.ZERO_QUERY_URL == "https://${azurerm_container_app.server.ingress[0].fqdn}/api/query" && azurerm_container_app.zero.ingress[0].allow_insecure_connections
    error_message = "zero-cache calls the server over HTTPS, and the server calls the internal apps over plain HTTP inside the environment"
  }
  assert {
    condition     = azurerm_container_app.server.template[0].container[0].readiness_probe[0].path == "/health/live"
    error_message = "The platform judges the server by its own liveness, not zero-cache's or the gateway's"
  }
  assert {
    condition     = contains([for secret in azurerm_container_app.server.secret : secret.name], "spyria-oidc-client-secret") && !contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_GOOGLE_CLIENT_SECRET") && !contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_SMTP_URL")
    error_message = "Set secrets live in Key Vault; unset optional ones are left out"
  }
  assert {
    condition     = alltrue([for secret in azurerm_container_app.server.secret : secret.key_vault_secret_id != null])
    error_message = "The apps read their secrets from Key Vault"
  }
  assert {
    condition     = azurerm_container_app_custom_domain.hostname[0].name == "spyria.example.com" && azurerm_container_app_environment_managed_certificate.hostname[0].subject_name == "spyria.example.com" && azurerm_container_app_environment_managed_certificate.hostname[0].domain_control_validation == "CNAME" && output.certificate_command == "az containerapp hostname bind --resource-group spyria --name spyria-server --hostname spyria.example.com --certificate /subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria/providers/Microsoft.App/managedEnvironments/spyria/managedCertificates/spyria-example-com"
    error_message = "The hostname is added to the server, the module owns its managed certificate, so destroying removes it, and one az command binds it"
  }
  assert {
    condition     = startswith(output.setup_link, "https://spyria.example.com/?setup=")
    error_message = "The setup link carries the setup token"
  }
  assert {
    condition     = azurerm_container_app.zero.template[0].container[0].startup_probe[0].port == 4848 && azurerm_container_app.zero.template[0].container[0].startup_probe[0].interval_seconds * azurerm_container_app.zero.template[0].container[0].startup_probe[0].failure_count_threshold >= 1800
    error_message = "zero-cache gets 30 minutes for its first sync before Container Apps restarts it"
  }
  assert {
    condition     = length(regexall("BEGIN CERTIFICATE", module.settings.database_ca_environment.SPYRIA_DATABASE_CA)) == 3 && alltrue([for app in [azurerm_container_app.server, azurerm_container_app.zero, azurerm_container_app.gateway] : alltrue([for container in concat(app.template[0].container, app.template[0].init_container) : contains([for mount in container.volume_mounts : mount.path], "/database-ca")])])
    error_message = "Every container checks the database certificate and its name against the Azure root CAs, which each app writes to a volume before anything connects"
  }
}

run "before_the_hostname_is_bound_it_names_the_records_to_create_at_any_dns_provider" {
  command = apply
  assert {
    condition     = length(output.dns_records) == 2 && output.dns_records[0].name == "spyria.example.com" && output.dns_records[0].type == "CNAME" && output.dns_records[1].name == "asuid.spyria.example.com" && output.dns_records[1].type == "TXT" && output.dns_records[1].value == "VERIFICATION"
    error_message = "The CNAME and the verification TXT are named"
  }
  assert {
    condition     = length(azurerm_container_app_custom_domain.hostname) == 0 && length(azurerm_container_app_environment_managed_certificate.hostname) == 0 && output.certificate_command == ""
    error_message = "The hostname and its certificate wait for their records"
  }
}

run "email_sending_gives_the_server_its_from_address_and_its_smtp_url_as_a_secret" {
  command = apply
  variables {
    mail_from = "Spyria <no-reply@example.com>"
    smtp_url  = "smtps://resend:smtp-secret@smtp.resend.com:465"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_MAIL_FROM == "Spyria <no-reply@example.com>" && contains([for secret in azurerm_container_app.server.secret : secret.name], "spyria-smtp-url")
    error_message = "The server gets the from address as a setting and the SMTP URL from Key Vault"
  }
}

run "email_sending_takes_its_from_address_and_smtp_url_together" {
  command = plan
  variables {
    smtp_url = "smtps://resend:smtp-secret@smtp.resend.com:465"
  }
  expect_failures = [var.smtp_url]
}

run "email_sending_takes_an_smtp_url_only" {
  command = plan
  variables {
    mail_from = "Spyria <no-reply@example.com>"
    smtp_url  = "https://resend:smtp-secret@smtp.resend.com"
  }
  expect_failures = [var.smtp_url]
}

run "at_size_large_every_app_with_its_init_containers_fits_one_consumption_app" {
  command = apply
  variables {
    size = "large"
  }
  assert {
    condition = alltrue([for app in [azurerm_container_app.server, azurerm_container_app.zero, azurerm_container_app.gateway] :
      sum(concat([for container in app.template[0].container : container.cpu], [for container in app.template[0].init_container : container.cpu])) <= 4 &&
      sum(concat([for container in app.template[0].container : tonumber(trimsuffix(container.memory, "Gi"))], [for container in app.template[0].init_container : tonumber(trimsuffix(container.memory, "Gi"))])) <= 8
    ])
    error_message = "A Consumption app takes at most 4 vCPU and 8 GiB across its containers and init containers"
  }
}

run "the_digest_before_a_change" {
  command = apply
  module {
    source = "./"
  }
  variables {
    google_client_id     = "spyria.apps.googleusercontent.com"
    google_client_secret = "before-secret"
  }
  override_resource {
    target = module.secrets.random_password.secret
    values = { result = "PinnedSecretValueForTheDigestTest0123456789abcd" }
  }
  override_resource {
    target = module.secrets.random_string.gateway_admin_user
    values = { result = "pinnedus" }
  }
  override_resource {
    target = module.secrets.random_string.install_host_token
    values = { result = "ABCDEFGHJKMNPQRS" }
  }
}

run "every_app_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it" {
  command = apply
  module {
    source = "../control-plane"
  }
  override_resource {
    target = module.secrets.random_password.secret
    values = { result = "PinnedSecretValueForTheDigestTest0123456789abcd" }
  }
  override_resource {
    target = module.secrets.random_string.gateway_admin_user
    values = { result = "pinnedus" }
  }
  override_resource {
    target = module.secrets.random_string.install_host_token
    values = { result = "ABCDEFGHJKMNPQRS" }
  }
  variables {
    google_client_id     = "spyria.apps.googleusercontent.com"
    google_client_secret = "rotated-secret"
  }
  assert {
    condition = alltrue([for app in [azurerm_container_app.server, azurerm_container_app.zero, azurerm_container_app.gateway] :
      alltrue([for container in app.template[0].container :
    contains([for env in container.env : env.value if env.name == "SPYRIA_SECRETS_DIGEST"], output.secrets_digest)])])
    error_message = "Every container carries the new digest, so the platform restarts it with the changed secret"
  }
}

run "a_changed_secret_value_changes_the_digest" {
  command = apply
  module {
    source = "../../shared/tests/two-values"
  }
  variables {
    before = run.the_digest_before_a_change.secrets_digest
    after  = run.every_app_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it.secrets_digest
  }
  assert {
    condition     = var.before != var.after
    error_message = "A changed secret value changes the digest every service carries"
  }
}

run "the_same_values_applied_again" {
  command = apply
  module {
    source = "../../azure/control-plane"
  }
  variables {
    google_client_id     = "spyria.apps.googleusercontent.com"
    google_client_secret = "before-secret"
  }
  override_resource {
    target = module.secrets.random_password.secret
    values = { result = "PinnedSecretValueForTheDigestTest0123456789abcd" }
  }
  override_resource {
    target = module.secrets.random_string.gateway_admin_user
    values = { result = "pinnedus" }
  }
  override_resource {
    target = module.secrets.random_string.install_host_token
    values = { result = "ABCDEFGHJKMNPQRS" }
  }
}

run "the_same_secret_values_give_the_same_digest" {
  command = apply
  module {
    source = "../../shared/tests/two-values"
  }
  variables {
    before = run.the_digest_before_a_change.secrets_digest
    after  = run.the_same_values_applied_again.secrets_digest
  }
  assert {
    condition     = var.before == var.after
    error_message = "The digest depends on the secret values alone, so an apply that changes no secret restarts nothing"
  }
}

run "every_account_listed_to_apply_can_read_and_write_the_secrets_whichever_of_them_applies" {
  command = apply
  variables {
    secret_admin_object_ids = ["00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-0000000000AA"]
  }
  assert {
    condition     = toset(keys(azurerm_role_assignment.deployer_writes_secrets)) == toset(["00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-0000000000aa"])
    error_message = "Every listed account is a Key Vault Secrets Officer"
  }
}

run "the_other_listed_account_applying_keeps_the_same_grants" {
  command = apply
  override_data {
    target = data.azurerm_client_config.current
    values = { tenant_id = "00000000-0000-0000-0000-000000000001", object_id = "00000000-0000-0000-0000-0000000000aa" }
  }
  variables {
    secret_admin_object_ids = ["00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-0000000000aa"]
  }
  assert {
    condition     = toset(keys(azurerm_role_assignment.deployer_writes_secrets)) == toset(["00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-0000000000aa"])
    error_message = "An apply by another listed account takes no access from the first"
  }
}

run "an_account_that_applies_without_being_listed_is_refused" {
  command = plan
  variables {
    secret_admin_object_ids = ["00000000-0000-0000-0000-0000000000aa"]
  }
  expect_failures = [azurerm_role_assignment.deployer_writes_secrets]
}

run "without_a_state_backend_there_is_no_upgrade_job" {
  command = apply

  assert {
    condition     = length(azurerm_container_app_job.upgrade) == 0 && length(azurerm_role_assignment.server_requests_upgrades) == 0 && length(azurerm_logic_app_workflow.upgrade) == 0
    error_message = "No upgrade job without a state backend"
  }
  assert {
    condition     = length(azurerm_resource_group.created_hosts) == 0 && length(azurerm_role_definition.created_hosts) == 0 && length(azurerm_role_assignment.server_creates_hosts) == 0 && length(azurerm_role_assignment.server_joins_created_hosts) == 0
    error_message = "Without the upgrade job no workspace creates hosts, whatever created_hosts says"
  }
  assert {
    condition     = !contains([for env in azurerm_container_app.server.template[0].container[0].env : env.name], "SPYRIA_MACHINE_CLOUD") && !contains([for env in azurerm_container_app.server.template[0].container[0].env : env.name], "SPYRIA_CREATED_HOSTS")
    error_message = "Without created hosts the server is told of no machine cloud and no limit"
  }
}

run "with_a_state_backend_the_upgrade_job_applies_the_same_variables_and_the_server_may_start_it" {
  command = apply

  variables {
    secret_admin_object_ids = ["00000000-0000-0000-0000-000000000002"]
    upgrade = {
      backend   = { resource_group_name = "spyria-state", storage_account_name = "spyriastate", container_name = "tofu-state", key = "spyria.tfstate", subscription_id = "00000000-0000-0000-0000-000000000000" }
      variables = { hostname = "spyria.example.com", size = "small" }
    }
  }

  assert {
    condition     = azurerm_container_app_job.upgrade[0].template[0].container[0].image == "ghcr.io/camil-h/spyria-updater:1.2.0" && azurerm_container_app_job.upgrade[0].template[0].container[0].args == tolist(["cloud-upgrade", "azure"])
    error_message = "The upgrade job runs the updater image of the running version"
  }
  assert {
    condition     = contains([for env in azurerm_container_app_job.upgrade[0].template[0].container[0].env : env.name if env.value == "1.2.0"], "TF_VAR_spyria_version")
    error_message = "The upgrade job applies the root variables again"
  }
  assert {
    condition     = azurerm_role_assignment.server_requests_upgrades[0].scope == azurerm_logic_app_workflow.upgrade[0].id && azurerm_role_assignment.server_requests_upgrades[0].principal_id == azurerm_user_assigned_identity.apps.principal_id && azurerm_role_definition.upgrade_request[0].permissions[0].actions == tolist(["Microsoft.Logic/workflows/triggers/listCallbackUrl/action"])
    error_message = "The server may only call the trigger of the upgrade workflow, which it cannot change"
  }
  assert {
    condition     = azurerm_role_assignment.server_reads_upgrades[0].scope == azurerm_container_app_job.upgrade[0].id && azurerm_role_assignment.server_reads_upgrades[0].role_definition_name == "Reader"
    error_message = "The server only reads the upgrade job, so it cannot start it with a template of its own"
  }
  assert {
    condition     = azurerm_role_assignment.workflow_starts_upgrades[0].scope == azurerm_container_app_job.upgrade[0].id && azurerm_role_assignment.workflow_starts_upgrades[0].principal_id == azurerm_logic_app_workflow.upgrade[0].identity[0].principal_id && azurerm_role_definition.upgrade_start[0].permissions[0].actions == tolist(["Microsoft.App/jobs/start/action"])
    error_message = "Only the upgrade workflow starts the upgrade job"
  }
  assert {
    condition     = jsondecode(azurerm_logic_app_action_custom.upgrade[0].body).inputs.uri == "https://management.azure.com${azurerm_container_app_job.upgrade[0].id}/start?api-version=2024-03-01" && !contains(keys(jsondecode(azurerm_logic_app_action_custom.upgrade[0].body).inputs), "body") && jsondecode(azurerm_logic_app_action_custom.upgrade[0].body).inputs.retryPolicy == { type = "none" }
    error_message = "The workflow starts the job once, as it is defined, with no template of its own"
  }
}

run "with_the_upgrade_job_each_workspace_may_create_a_host_in_the_created_hosts_resource_group" {
  command = apply

  variables {
    secret_admin_object_ids = ["00000000-0000-0000-0000-000000000002"]
    upgrade = {
      backend   = { resource_group_name = "spyria-state", storage_account_name = "spyriastate", container_name = "tofu-state", key = "spyria.tfstate", subscription_id = "00000000-0000-0000-0000-000000000000" }
      variables = { hostname = "spyria.example.com" }
    }
  }

  override_resource {
    target = azurerm_resource_group.created_hosts
    values = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria-created-hosts" }
  }

  assert {
    condition = jsondecode(one([for env in azurerm_container_app.server.template[0].container[0].env : env.value if env.name == "SPYRIA_MACHINE_CLOUD"])) == {
      cloud                  = "azure"
      subscription           = "00000000-0000-0000-0000-000000000000"
      resourceGroup          = "spyria-created-hosts"
      location               = "westeurope"
      subnetId               = azurerm_subnet.hosts.id
      networkSecurityGroupId = azurerm_network_security_group.created_hosts[0].id
      clientId               = "00000000-0000-0000-0000-000000000004"
    } && one([for env in azurerm_container_app.server.template[0].container[0].env : env.value if env.name == "SPYRIA_CREATED_HOSTS"]) == "1"
    error_message = "The server is told the resource group, subnet and network security group of created hosts, the apps identity to call Azure with, and that each workspace may create one"
  }
  assert {
    condition     = azurerm_resource_group.created_hosts[0].name == "spyria-created-hosts" && azurerm_network_security_group.created_hosts[0].resource_group_name == "spyria" && length(azurerm_network_security_group.created_hosts[0].security_rule) == 0
    error_message = "Created hosts live in a resource group of their own, behind a network security group that lets nothing in from outside, kept out of their group so the server cannot change it"
  }
  assert {
    condition     = azurerm_role_assignment.server_creates_hosts[0].scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria-created-hosts" && azurerm_role_definition.created_hosts[0].assignable_scopes == tolist(["/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/spyria-created-hosts"]) && azurerm_role_assignment.server_creates_hosts[0].principal_id == azurerm_user_assigned_identity.apps.principal_id && azurerm_role_assignment.server_creates_hosts[0].role_definition_id == azurerm_role_definition.created_hosts[0].role_definition_resource_id
    error_message = "The apps identity manages created hosts in their resource group only, never the subscription or the deployment's group"
  }
  assert {
    condition     = alltrue([for action in azurerm_role_definition.created_hosts[0].permissions[0].actions : anytrue([for kind in ["Microsoft.Compute/virtualMachines/", "Microsoft.Compute/disks/", "Microsoft.Network/networkInterfaces/", "Microsoft.Network/publicIPAddresses/"] : startswith(action, kind)])]) && !anytrue([for action in azurerm_role_definition.created_hosts[0].permissions[0].actions : strcontains(action, "*")]) && contains(azurerm_role_definition.created_hosts[0].permissions[0].actions, "Microsoft.Compute/virtualMachines/deallocate/action") && !contains(azurerm_role_definition.created_hosts[0].permissions[0].actions, "Microsoft.Compute/virtualMachines/powerOff/action")
    error_message = "The role allows only named actions on VMs, disks, network interfaces and public IPs, and stops a VM by deallocating it"
  }
  assert {
    condition     = { for key, assignment in azurerm_role_assignment.server_joins_created_hosts : key => assignment.scope } == { subnet = azurerm_subnet.hosts.id, network_security_group = azurerm_network_security_group.created_hosts[0].id } && toset(azurerm_role_definition.created_hosts_join[0].permissions[0].actions) == toset(["Microsoft.Network/virtualNetworks/subnets/join/action", "Microsoft.Network/networkSecurityGroups/join/action"])
    error_message = "The apps identity may only join the hosts' subnet and the created hosts' network security group, on those two resources"
  }
}

run "with_the_upgrade_job_and_no_created_hosts_the_server_creates_none_but_still_manages_those_it_created" {
  command = apply

  variables {
    created_hosts           = 0
    secret_admin_object_ids = ["00000000-0000-0000-0000-000000000002"]
    upgrade = {
      backend   = { resource_group_name = "spyria-state", storage_account_name = "spyriastate", container_name = "tofu-state", key = "spyria.tfstate", subscription_id = "00000000-0000-0000-0000-000000000000" }
      variables = { hostname = "spyria.example.com" }
    }
  }

  assert {
    condition     = length(azurerm_resource_group.created_hosts) == 1 && length(azurerm_role_assignment.server_creates_hosts) == 1 && contains([for env in azurerm_container_app.server.template[0].container[0].env : env.name], "SPYRIA_MACHINE_CLOUD") && anytrue([for env in azurerm_container_app.server.template[0].container[0].env : env.name == "SPYRIA_CREATED_HOSTS" && env.value == "0"])
    error_message = "created_hosts = 0 lets no workspace create a host, and keeps the rights that stop and delete the hosts already created"
  }
}

run "created_hosts_is_a_whole_number_0_or_more" {
  command = plan
  variables {
    created_hosts = -1
  }
  expect_failures = [var.created_hosts]
}

run "the_upgrade_job_needs_the_accounts_that_apply_from_setup" {
  command = plan

  variables {
    upgrade = {
      backend   = { resource_group_name = "spyria-state", storage_account_name = "spyriastate", subscription_id = "00000000-0000-0000-0000-000000000000" }
      variables = {}
    }
  }

  expect_failures = [azurerm_user_assigned_identity.upgrade]
}

run "the_server_serves_the_organizations_the_setup_answered" {
  command = plan
  variables {
    organizations = "one"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_ORGANIZATIONS == "one"
    error_message = "The server gets the organizations it serves as a setting"
  }
}

run "the_organizations_are_one_or_several" {
  command = plan
  variables {
    organizations = "two"
  }
  expect_failures = [var.organizations]
}

run "billing_is_off_unless_the_setup_turned_it_on" {
  command = plan
  assert {
    condition     = module.settings.server_environment.SPYRIA_BILLING == "off" && module.settings.migrate_environment.SPYRIA_BILLING == "off" && !contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_STRIPE_SECRET_KEY") && !contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_STRIPE_WEBHOOK_SECRET")
    error_message = "Without billing, every workspace has every feature and no limit, and no Stripe secret is stored"
  }
}

run "billing_through_stripe_gives_the_server_its_lookup_keys_as_settings_and_its_keys_as_secrets_the_upgrade_job_reads_too" {
  command = apply
  variables {
    secret_admin_object_ids          = ["00000000-0000-0000-0000-000000000002"]
    organizations                    = "several"
    billing                          = "stripe"
    stripe_secret_key                = "sk_test_stripe-secret"
    stripe_webhook_secret            = "whsec_stripe-signing"
    stripe_team_monthly_lookup_key   = "spyria-team-monthly"
    stripe_team_yearly_lookup_key    = "spyria-team-yearly"
    stripe_runtime_small_lookup_key  = "spyria-runtime-small"
    stripe_runtime_medium_lookup_key = "spyria-runtime-medium"
    stripe_runtime_large_lookup_key  = "spyria-runtime-large"
    runtime_hours_small              = "40"
    runtime_hours_medium             = "20"
    runtime_hours_large              = "7.5"
    runtime_trial_days               = "14"
    upgrade = {
      backend   = { resource_group_name = "spyria-state", storage_account_name = "spyriastate", container_name = "tofu-state", key = "spyria.tfstate", subscription_id = "00000000-0000-0000-0000-000000000000" }
      variables = { hostname = "spyria.example.com", billing = "stripe" }
    }
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_BILLING == "stripe" && module.settings.migrate_environment.SPYRIA_BILLING == "stripe" && module.settings.server_environment.SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY == "spyria-team-monthly" && module.settings.server_environment.SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY == "spyria-team-yearly" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY == "spyria-runtime-small" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY == "spyria-runtime-medium" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY == "spyria-runtime-large" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_SMALL == "40" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_MEDIUM == "20" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_LARGE == "7.5" && module.settings.server_environment.SPYRIA_RUNTIME_TRIAL_DAYS == "14"
    error_message = "The server gets billing, the lookup keys of the Team and runtime prices and the hours of each size a Team workspace includes and its trial days as settings"
  }
  assert {
    condition     = contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_STRIPE_SECRET_KEY") && contains(keys(azurerm_key_vault_secret.setting), "SPYRIA_STRIPE_WEBHOOK_SECRET")
    error_message = "The Stripe secret key and webhook signing secret live in Key Vault"
  }
  assert {
    condition     = length(setsubtract(["TF_VAR_stripe_secret_key", "TF_VAR_stripe_webhook_secret"], [for env in azurerm_container_app_job.upgrade[0].template[0].container[0].env : env.name if env.secret_name != null])) == 0 && contains([for env in azurerm_container_app_job.upgrade[0].template[0].container[0].env : env.name if env.value == "stripe"], "TF_VAR_billing")
    error_message = "The upgrade job applies billing again, with the Stripe secrets from Key Vault"
  }
}

run "billing_is_off_or_stripe" {
  command = plan
  variables {
    billing = "paypal"
  }
  expect_failures = [var.billing]
}

run "billing_through_stripe_needs_several_organizations" {
  command = plan
  variables {
    organizations                    = "one"
    billing                          = "stripe"
    stripe_secret_key                = "sk_test_stripe-secret"
    stripe_webhook_secret            = "whsec_stripe-signing"
    stripe_team_monthly_lookup_key   = "spyria-team-monthly"
    stripe_team_yearly_lookup_key    = "spyria-team-yearly"
    stripe_runtime_small_lookup_key  = "spyria-runtime-small"
    stripe_runtime_medium_lookup_key = "spyria-runtime-medium"
    stripe_runtime_large_lookup_key  = "spyria-runtime-large"
    runtime_hours_small              = "40"
    runtime_hours_medium             = "20"
    runtime_hours_large              = "7.5"
  }
  expect_failures = [var.billing]
}

run "billing_through_stripe_needs_its_secret_key_webhook_secret_and_both_lookup_keys" {
  command = plan
  variables {
    billing                        = "stripe"
    stripe_secret_key              = "sk_test_stripe-secret"
    stripe_team_monthly_lookup_key = "spyria-team-monthly"
  }
  expect_failures = [var.stripe_secret_key]
}

run "billing_through_stripe_needs_the_lookup_keys_of_the_runtime_prices_and_the_hours_a_team_workspace_includes" {
  command = plan
  variables {
    organizations                   = "several"
    billing                         = "stripe"
    stripe_secret_key               = "sk_test_stripe-secret"
    stripe_webhook_secret           = "whsec_stripe-signing"
    stripe_team_monthly_lookup_key  = "spyria-team-monthly"
    stripe_team_yearly_lookup_key   = "spyria-team-yearly"
    stripe_runtime_small_lookup_key = "spyria-runtime-small"
    runtime_hours_small             = "40"
  }
  expect_failures = [var.stripe_secret_key]
}

run "the_hours_a_team_workspace_includes_are_a_number_from_0" {
  command = plan
  variables {
    runtime_hours_small  = "forty"
    runtime_hours_medium = "-2"
    runtime_hours_large  = "7,5"
  }
  expect_failures = [var.runtime_hours_small, var.runtime_hours_medium, var.runtime_hours_large]
}

run "the_trial_days_are_a_whole_number_from_0" {
  command = plan
  variables {
    runtime_trial_days = "1.5"
  }
  expect_failures = [var.runtime_trial_days]
}

run "the_enterprise_url_reaches_the_server" {
  command = plan
  variables {
    enterprise_url = "mailto:sales@example.com"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_ENTERPRISE_URL == "mailto:sales@example.com"
    error_message = "The server gets where members ask about the Enterprise plan as a setting"
  }
}

run "the_enterprise_url_is_an_https_url_or_a_mailto_address" {
  command = plan
  variables {
    enterprise_url = "http://example.com/enterprise"
  }
  expect_failures = [var.enterprise_url]
}

run "an_enterprise_mailto_without_an_address_is_refused" {
  command = plan
  variables {
    enterprise_url = "mailto:sales"
  }
  expect_failures = [var.enterprise_url]
}

run "an_enterprise_https_url_without_a_host_is_refused" {
  command = plan
  variables {
    enterprise_url = "https://"
  }
  expect_failures = [var.enterprise_url]
}

run "the_terms_and_privacy_urls_reach_the_server" {
  command = plan
  variables {
    terms_url   = "https://example.com/terms"
    privacy_url = "https://example.com/privacy"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_TERMS_URL == "https://example.com/terms" && module.settings.server_environment.SPYRIA_PRIVACY_URL == "https://example.com/privacy"
    error_message = "The server gets the terms and privacy links that free workspaces ask to accept as settings"
  }
}

run "a_terms_url_that_is_not_https_is_refused" {
  command = plan
  variables {
    terms_url   = "http://example.com/terms"
    privacy_url = "https://example.com/privacy"
  }
  expect_failures = [var.terms_url]
}

run "a_terms_url_without_a_privacy_url_is_refused" {
  command = plan
  variables {
    terms_url = "https://example.com/terms"
  }
  expect_failures = [var.privacy_url]
}
