terraform {
  required_version = ">= 1.8"
  required_providers {
    google = { source = "hashicorp/google", version = "~> 7.0" }
  }
}

variable "name" {
  description = "Deployment name, the same as the control plane's"
  type        = string
  default     = "spyria"
}

variable "host_name" {
  description = "Name of this host among the deployment's, for its cloud resources: give each runtime host its own"
  type        = string
  default     = "runtime-host"
  validation {
    condition     = length(var.name) + length(var.host_name) <= 54
    error_message = "name and host_name take at most 54 characters together, so the host's firewall rule name fits 63."
  }
}

variable "claim_url" {
  description = "Claim URL of the host: install_host_claim_url of the control plane for the first host, or <Spyria origin>/h/<code> for another host, with the one-time code an Add runtime host command ends with"
  type        = string
  sensitive   = true
}

variable "host_image" {
  description = "Published spyria-host image of the control plane's version (its host_image output)"
  type        = string
}

variable "size" {
  description = "small, medium or large: about 6, 14 or 30 runtimes at once"
  type        = string
  default     = "small"
  validation {
    condition     = contains(["small", "medium", "large"], var.size)
    error_message = "size is small, medium or large."
  }
}

variable "subnet_id" {
  description = "Subnetwork with a route to the internet through Cloud NAT, for example the runtime_host_subnet_id of the control plane"
  type        = string
}

variable "project" {
  type = string
}

variable "zone" {
  type    = string
  default = "europe-west1-b"
}

locals {
  subnet        = regex("projects/(?P<project>[^/]+)/regions/(?P<region>[^/]+)/subnetworks/(?P<name>[^/]+)$", var.subnet_id)
  machine_types = { small = "e2-standard-2", medium = "e2-standard-4", large = "e2-standard-8" }
  user_data = templatefile("${path.module}/../../shared/runtime-host/cloud-init.yaml.tftpl", {
    name       = var.name
    claim_url  = var.claim_url
    host_image = var.host_image
  })
}

data "google_compute_subnetwork" "selected" {
  project = local.subnet.project
  region  = local.subnet.region
  name    = local.subnet.name
}

resource "google_project_service" "iap" {
  project            = var.project
  service            = "iap.googleapis.com"
  disable_on_destroy = false
}

resource "google_compute_firewall" "iap_ssh" {
  project       = local.subnet.project
  name          = "${var.name}-${var.host_name}-iap-ssh"
  network       = data.google_compute_subnetwork.selected.network
  direction     = "INGRESS"
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["${var.name}-${var.host_name}"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_instance" "host" {
  project                   = var.project
  name                      = "${var.name}-${var.host_name}"
  zone                      = var.zone
  machine_type              = local.machine_types[var.size]
  allow_stopping_for_update = true
  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 100
      type  = "pd-balanced"
    }
  }
  tags = ["${var.name}-${var.host_name}"]
  network_interface {
    subnetwork = var.subnet_id
  }
  metadata = {
    user-data              = local.user_data
    block-project-ssh-keys = "true"
    enable-oslogin         = "TRUE"
  }
  shielded_instance_config {
    enable_secure_boot = true
  }
  lifecycle {
    ignore_changes = [metadata["user-data"], boot_disk[0].initialize_params[0].image]
  }
}

output "instance_id" {
  value = google_compute_instance.host.id
}

output "host_access_command" {
  description = "Opens a shell on the host through Identity-Aware Proxy: run sudo -i there, then the host's update command"
  value       = "gcloud compute ssh ${google_compute_instance.host.name} --project ${var.project} --zone ${var.zone} --tunnel-through-iap"
  depends_on  = [google_compute_firewall.iap_ssh, google_project_service.iap]
}
