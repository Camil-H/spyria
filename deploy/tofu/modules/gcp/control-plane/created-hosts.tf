locals {
  created_hosts         = local.upgrades ? var.created_hosts : 0
  manages_created_hosts = local.upgrades
  created_host_name     = "${var.name}-created-"
  created_host_tag      = "${var.name}-created-host"
  created_host_zone     = "${var.region}-b"
  created_host_roles    = replace(var.name, "-", "_")
  created_host_environment = local.manages_created_hosts ? {
    SPYRIA_MACHINE_CLOUD = jsonencode({
      cloud            = "gcp"
      project          = var.project
      zone             = local.created_host_zone
      instanceTemplate = google_compute_instance_template.created_host[0].id
    })
    SPYRIA_CREATED_HOSTS = tostring(local.created_hosts)
  } : {}
  created_host_condition = join(" || ", [
    "(resource.type == 'compute.googleapis.com/Disk' && resource.name.extract('/disks/{name}').startsWith('${local.created_host_name}'))",
    "(resource.type == 'compute.googleapis.com/Instance' && resource.name.extract('/instances/{name}').startsWith('${local.created_host_name}'))",
    "(resource.type != 'compute.googleapis.com/Disk' && resource.type != 'compute.googleapis.com/Instance')",
  ])
}

resource "google_compute_instance_template" "created_host" {
  count        = local.manages_created_hosts ? 1 : 0
  project      = var.project
  name         = local.created_host_tag
  machine_type = "e2-standard-2"
  disk {
    boot         = true
    auto_delete  = true
    source_image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
    disk_size_gb = 100
    disk_type    = "pd-balanced"
  }
  tags = [local.created_host_tag]
  network_interface {
    subnetwork = google_compute_subnetwork.hosts.id
  }
  metadata = {
    block-project-ssh-keys = "true"
    enable-oslogin         = "TRUE"
  }
  shielded_instance_config {
    enable_secure_boot = true
  }
  depends_on = [google_compute_router_nat.main]
}

resource "google_compute_firewall" "created_host_iap_ssh" {
  count         = local.manages_created_hosts ? 1 : 0
  project       = var.project
  name          = "${local.created_host_tag}-iap-ssh"
  network       = google_compute_network.main.id
  direction     = "INGRESS"
  source_ranges = ["35.235.240.0/20"]
  target_tags   = [local.created_host_tag]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_project_iam_custom_role" "manages_created_hosts" {
  count       = local.manages_created_hosts ? 1 : 0
  project     = var.project
  role_id     = "${local.created_host_roles}_manages_created_hosts"
  title       = "Spyria ${var.name}: manages created hosts"
  description = "Creates, starts, stops, resizes and deletes the runtime host VMs named ${local.created_host_name}*, under the condition of its grant"
  permissions = [
    "compute.instances.create",
    "compute.instances.get",
    "compute.instances.setMetadata",
    "compute.instances.setLabels",
    "compute.instances.setTags",
    "compute.instances.start",
    "compute.instances.stop",
    "compute.instances.setMachineType",
    "compute.instances.delete",
    "compute.disks.create",
    "compute.disks.delete",
    "compute.zoneOperations.get",
  ]
}

resource "google_project_iam_member" "services_manage_created_hosts" {
  count   = local.manages_created_hosts ? 1 : 0
  project = var.project
  role    = google_project_iam_custom_role.manages_created_hosts[0].id
  member  = "serviceAccount:${google_service_account.services.email}"
  condition {
    title       = "Only ${local.created_host_name}* instances and disks"
    description = "Instances and disks whose name starts with ${local.created_host_name}, and the operations of the calls on them"
    expression  = local.created_host_condition
  }
}

resource "google_project_iam_custom_role" "lists_instances" {
  count       = local.manages_created_hosts ? 1 : 0
  project     = var.project
  role_id     = "${local.created_host_roles}_lists_instances"
  title       = "Spyria ${var.name}: lists instances"
  description = "Lists the project's instances, so the server finds its created hosts by their label"
  permissions = ["compute.instances.list"]
}

resource "google_project_iam_member" "services_list_instances" {
  count   = local.manages_created_hosts ? 1 : 0
  project = var.project
  role    = google_project_iam_custom_role.lists_instances[0].id
  member  = "serviceAccount:${google_service_account.services.email}"
}

resource "google_project_iam_custom_role" "builds_created_hosts" {
  count       = local.manages_created_hosts ? 1 : 0
  project     = var.project
  role_id     = "${local.created_host_roles}_builds_created_hosts"
  title       = "Spyria ${var.name}: builds created hosts"
  description = "Uses the created hosts' instance template and subnetwork, granted on those two alone"
  permissions = ["compute.instanceTemplates.useReadOnly", "compute.subnetworks.use"]
}

resource "google_compute_subnetwork_iam_member" "services_use_the_hosts_subnetwork" {
  count      = local.manages_created_hosts ? 1 : 0
  project    = google_compute_subnetwork.hosts.project
  region     = google_compute_subnetwork.hosts.region
  subnetwork = google_compute_subnetwork.hosts.name
  role       = google_project_iam_custom_role.builds_created_hosts[0].id
  member     = "serviceAccount:${google_service_account.services.email}"
}

resource "google_compute_instance_template_iam_member" "services_use_the_template" {
  count   = local.manages_created_hosts ? 1 : 0
  project = var.project
  name    = google_compute_instance_template.created_host[0].name
  role    = google_project_iam_custom_role.builds_created_hosts[0].id
  member  = "serviceAccount:${google_service_account.services.email}"
}
