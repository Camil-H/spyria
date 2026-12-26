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
  updater_image    = startswith(var.images, "ghcr.io/") ? "${local.ghcr_mirror}/${local.images_path}/spyria-updater:${var.spyria_version}" : module.settings.updater_image
  upgrade_job = local.upgrades ? jsonencode({
    cloud   = "gcp"
    project = var.project
    region  = var.region
    job     = local.upgrade_job_name
  }) : ""
}

resource "google_service_account" "upgrade" {
  count        = local.upgrades ? 1 : 0
  project      = var.project
  account_id   = "${var.name}-upgrade"
  display_name = "Spyria upgrade job"
  depends_on   = [google_project_service.api]
}

resource "google_project_iam_member" "upgrade_applies" {
  count   = local.upgrades ? 1 : 0
  project = var.project
  role    = "roles/owner"
  member  = "serviceAccount:${google_service_account.upgrade[0].email}"
}

resource "google_secret_manager_secret_iam_member" "upgrade_reads" {
  for_each  = local.upgrades ? setintersection(local.secret_names, values(local.upgrade_secrets)) : []
  project   = var.project
  secret_id = google_secret_manager_secret.setting[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.upgrade[0].email}"
}

resource "google_cloud_run_v2_job" "upgrade" {
  count               = local.upgrades ? 1 : 0
  project             = var.project
  name                = local.upgrade_job_name
  location            = var.region
  deletion_protection = false
  template {
    task_count = 1
    template {
      service_account = google_service_account.upgrade[0].email
      timeout         = "3600s"
      max_retries     = 0
      containers {
        image = local.updater_image
        args  = ["cloud-upgrade", "gcp"]
        resources {
          limits = { cpu = "1", memory = "2Gi" }
        }
        dynamic "env" {
          for_each = merge(
            { for name, value in merge(var.upgrade.variables, { spyria_version = var.spyria_version }) : "TF_VAR_${name}" => value },
            { SPYRIA_STATE_BACKEND = jsonencode(var.upgrade.backend) },
          )
          content {
            name  = env.key
            value = env.value
          }
        }
        dynamic "env" {
          for_each = { for name, key in local.upgrade_secrets : name => key if contains(local.secret_names, key) }
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = google_secret_manager_secret.setting[env.value].secret_id
                version = "latest"
              }
            }
          }
        }
      }
    }
  }
  depends_on = [google_secret_manager_secret_iam_member.upgrade_reads, google_project_iam_member.upgrade_applies]
}

resource "google_project_iam_custom_role" "starts_upgrades" {
  count       = local.upgrades ? 1 : 0
  project     = var.project
  role_id     = "${replace(var.name, "-", "_")}_starts_upgrades"
  title       = "Spyria ${var.name}: starts upgrades"
  description = "Runs the upgrade job as it is defined, without overrides, and reads its executions"
  permissions = ["run.jobs.get", "run.jobs.run", "run.executions.get", "run.executions.list"]
}

resource "google_cloud_run_v2_job_iam_member" "server_starts_upgrades" {
  count    = local.upgrades ? 1 : 0
  project  = var.project
  location = var.region
  name     = google_cloud_run_v2_job.upgrade[0].name
  role     = google_project_iam_custom_role.starts_upgrades[0].id
  member   = "serviceAccount:${google_service_account.services.email}"
}
