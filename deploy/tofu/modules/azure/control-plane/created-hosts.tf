locals {
  created_hosts         = local.upgrades ? var.created_hosts : 0
  manages_created_hosts = local.upgrades
  created_host_actions = [
    "Microsoft.Compute/virtualMachines/read",
    "Microsoft.Compute/virtualMachines/write",
    "Microsoft.Compute/virtualMachines/delete",
    "Microsoft.Compute/virtualMachines/start/action",
    "Microsoft.Compute/virtualMachines/deallocate/action",
    "Microsoft.Compute/virtualMachines/instanceView/read",
    "Microsoft.Compute/disks/read",
    "Microsoft.Compute/disks/write",
    "Microsoft.Compute/disks/delete",
    "Microsoft.Network/networkInterfaces/read",
    "Microsoft.Network/networkInterfaces/write",
    "Microsoft.Network/networkInterfaces/delete",
    "Microsoft.Network/networkInterfaces/join/action",
    "Microsoft.Network/publicIPAddresses/read",
    "Microsoft.Network/publicIPAddresses/write",
    "Microsoft.Network/publicIPAddresses/delete",
    "Microsoft.Network/publicIPAddresses/join/action",
  ]
  created_host_join_actions = [
    "Microsoft.Network/virtualNetworks/subnets/join/action",
    "Microsoft.Network/networkSecurityGroups/join/action",
  ]
  created_host_environment = local.manages_created_hosts ? {
    SPYRIA_MACHINE_CLOUD = jsonencode({
      cloud                  = "azure"
      subscription           = data.azurerm_client_config.current.subscription_id
      resourceGroup          = azurerm_resource_group.created_hosts[0].name
      location               = azurerm_resource_group.created_hosts[0].location
      subnetId               = azurerm_subnet.hosts.id
      networkSecurityGroupId = azurerm_network_security_group.created_hosts[0].id
      clientId               = azurerm_user_assigned_identity.apps.client_id
    })
    SPYRIA_CREATED_HOSTS = tostring(local.created_hosts)
  } : {}
}

resource "azurerm_resource_group" "created_hosts" {
  count    = local.manages_created_hosts ? 1 : 0
  name     = "${var.name}-created-hosts"
  location = var.location
}

resource "azurerm_network_security_group" "created_hosts" {
  count               = local.manages_created_hosts ? 1 : 0
  name                = "${var.name}-created-hosts"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_role_definition" "created_hosts" {
  count             = local.manages_created_hosts ? 1 : 0
  name              = "${var.name}-created-hosts"
  scope             = azurerm_resource_group.created_hosts[0].id
  description       = "Creates, starts, stops, resizes and deletes the runtime host VMs Spyria creates, with their disks, network interfaces and public IPs"
  assignable_scopes = [azurerm_resource_group.created_hosts[0].id]
  permissions {
    actions = local.created_host_actions
  }
}

resource "azurerm_role_definition" "created_hosts_join" {
  count             = local.manages_created_hosts ? 1 : 0
  name              = "${var.name}-created-hosts-join"
  scope             = azurerm_resource_group.main.id
  description       = "Puts the runtime host VMs Spyria creates in the deployment's subnet, behind their network security group"
  assignable_scopes = [azurerm_resource_group.main.id]
  permissions {
    actions = local.created_host_join_actions
  }
}

resource "azurerm_role_assignment" "server_creates_hosts" {
  count              = local.manages_created_hosts ? 1 : 0
  scope              = azurerm_resource_group.created_hosts[0].id
  role_definition_id = azurerm_role_definition.created_hosts[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.apps.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "server_joins_created_hosts" {
  for_each = local.manages_created_hosts ? {
    subnet                 = azurerm_subnet.hosts.id
    network_security_group = azurerm_network_security_group.created_hosts[0].id
  } : {}
  scope              = each.value
  role_definition_id = azurerm_role_definition.created_hosts_join[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.apps.principal_id
  principal_type     = "ServicePrincipal"
}
