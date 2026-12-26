locals {
  upgrades = var.upgrade != null
  upgrade_secrets = {
    TF_VAR_google_client_secret    = "SPYRIA_GOOGLE_CLIENT_SECRET"
    TF_VAR_microsoft_client_secret = "SPYRIA_MICROSOFT_CLIENT_SECRET"
    TF_VAR_oidc_client_secret      = "SPYRIA_OIDC_CLIENT_SECRET"
    TF_VAR_smtp_url                = "SPYRIA_SMTP_URL"
    TF_VAR_stripe_secret_key       = "SPYRIA_STRIPE_SECRET_KEY"
    TF_VAR_stripe_webhook_secret   = "SPYRIA_STRIPE_WEBHOOK_SECRET"
  }
  upgrade_job_name = "${var.name}-upgrade"
  upgrade_job = local.upgrades ? jsonencode({
    cloud         = "azure"
    subscription  = data.azurerm_client_config.current.subscription_id
    resourceGroup = azurerm_resource_group.main.name
    job           = local.upgrade_job_name
    workflow      = local.upgrade_job_name
    trigger       = local.upgrade_trigger_name
    clientId      = azurerm_user_assigned_identity.apps.client_id
  }) : ""
  upgrade_trigger_name = "upgrade-requested"
  state_account_id     = local.upgrades ? "/subscriptions/${var.upgrade.backend.subscription_id}/resourceGroups/${var.upgrade.backend.resource_group_name}/providers/Microsoft.Storage/storageAccounts/${var.upgrade.backend.storage_account_name}" : ""
}

resource "azurerm_user_assigned_identity" "upgrade" {
  count               = local.upgrades ? 1 : 0
  name                = "${var.name}-upgrade"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  lifecycle {
    precondition {
      condition     = length(var.secret_admin_object_ids) > 0
      error_message = "The upgrade job applies too, so secret_admin_object_ids names the accounts that apply from spyria setup: spyria setup --cloud azure fills it with yours."
    }
  }
}

resource "azurerm_role_assignment" "upgrade_applies" {
  count                = local.upgrades ? 1 : 0
  scope                = "/subscriptions/${data.azurerm_client_config.current.subscription_id}"
  role_definition_name = "Owner"
  principal_id         = azurerm_user_assigned_identity.upgrade[0].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "upgrade_reads_state" {
  count                = local.upgrades ? 1 : 0
  scope                = local.state_account_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.upgrade[0].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "upgrade_writes_secrets" {
  count                = local.upgrades ? 1 : 0
  scope                = azurerm_key_vault.settings.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.upgrade[0].principal_id
  principal_type       = "ServicePrincipal"
}

resource "time_sleep" "upgrade_roles_propagate" {
  count           = local.upgrades ? 1 : 0
  create_duration = "120s"
  depends_on      = [azurerm_role_assignment.upgrade_writes_secrets, azurerm_role_assignment.upgrade_reads_state]
}

resource "azurerm_container_app_job" "upgrade" {
  count                        = local.upgrades ? 1 : 0
  name                         = local.upgrade_job_name
  location                     = azurerm_resource_group.main.location
  resource_group_name          = azurerm_resource_group.main.name
  container_app_environment_id = azurerm_container_app_environment.main.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 3600
  replica_retry_limit          = 0
  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.upgrade[0].id]
  }
  dynamic "secret" {
    for_each = setintersection(local.secret_names, values(local.upgrade_secrets))
    content {
      name                = local.vault_secret_of[secret.value]
      key_vault_secret_id = azurerm_key_vault_secret.setting[secret.value].versionless_id
      identity            = azurerm_user_assigned_identity.upgrade[0].id
    }
  }
  template {
    container {
      name   = "upgrade"
      image  = module.settings.updater_image
      args   = ["cloud-upgrade", "azure"]
      cpu    = 1
      memory = "2Gi"
      dynamic "env" {
        for_each = merge(
          { for name, value in merge(var.upgrade.variables, { spyria_version = var.spyria_version }) : "TF_VAR_${name}" => value },
          {
            SPYRIA_STATE_BACKEND = jsonencode(var.upgrade.backend)
            ARM_USE_MSI          = "true"
            ARM_CLIENT_ID        = azurerm_user_assigned_identity.upgrade[0].client_id
            ARM_TENANT_ID        = data.azurerm_client_config.current.tenant_id
            ARM_SUBSCRIPTION_ID  = data.azurerm_client_config.current.subscription_id
          },
        )
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = { for name, key in local.upgrade_secrets : name => key if contains(local.secret_names, key) }
        content {
          name        = env.key
          secret_name = local.vault_secret_of[env.value]
        }
      }
    }
  }
  depends_on = [time_sleep.upgrade_roles_propagate]
}

resource "azurerm_logic_app_workflow" "upgrade" {
  count               = local.upgrades ? 1 : 0
  name                = local.upgrade_job_name
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  identity {
    type = "SystemAssigned"
  }
}

resource "azurerm_logic_app_trigger_http_request" "upgrade" {
  count        = local.upgrades ? 1 : 0
  name         = local.upgrade_trigger_name
  logic_app_id = azurerm_logic_app_workflow.upgrade[0].id
  method       = "POST"
  schema       = jsonencode({})
}

resource "azurerm_logic_app_action_custom" "upgrade" {
  count        = local.upgrades ? 1 : 0
  name         = "start-the-upgrade-job"
  logic_app_id = azurerm_logic_app_workflow.upgrade[0].id
  body = jsonencode({
    type     = "Http"
    runAfter = {}
    inputs = {
      method         = "POST"
      uri            = "https://management.azure.com${azurerm_container_app_job.upgrade[0].id}/start?api-version=2024-03-01"
      authentication = { type = "ManagedServiceIdentity", audience = "https://management.azure.com/" }
      retryPolicy    = { type = "none" }
    }
  })
}

resource "azurerm_role_definition" "upgrade_start" {
  count             = local.upgrades ? 1 : 0
  name              = "${var.name}-upgrade-start"
  scope             = azurerm_resource_group.main.id
  description       = "Starts the upgrade job as it is defined"
  assignable_scopes = [azurerm_resource_group.main.id]
  permissions {
    actions = ["Microsoft.App/jobs/start/action"]
  }
}

resource "azurerm_role_assignment" "workflow_starts_upgrades" {
  count              = local.upgrades ? 1 : 0
  scope              = azurerm_container_app_job.upgrade[0].id
  role_definition_id = azurerm_role_definition.upgrade_start[0].role_definition_resource_id
  principal_id       = azurerm_logic_app_workflow.upgrade[0].identity[0].principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_definition" "upgrade_request" {
  count             = local.upgrades ? 1 : 0
  name              = "${var.name}-upgrade-request"
  scope             = azurerm_resource_group.main.id
  description       = "Asks for an upgrade through the trigger of the upgrade workflow, which starts the job unchanged"
  assignable_scopes = [azurerm_resource_group.main.id]
  permissions {
    actions = ["Microsoft.Logic/workflows/triggers/listCallbackUrl/action"]
  }
}

resource "azurerm_role_assignment" "server_requests_upgrades" {
  count              = local.upgrades ? 1 : 0
  scope              = azurerm_logic_app_workflow.upgrade[0].id
  role_definition_id = azurerm_role_definition.upgrade_request[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.apps.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "server_reads_upgrades" {
  count                = local.upgrades ? 1 : 0
  scope                = azurerm_container_app_job.upgrade[0].id
  role_definition_name = "Reader"
  principal_id         = azurerm_user_assigned_identity.apps.principal_id
  principal_type       = "ServicePrincipal"
}
