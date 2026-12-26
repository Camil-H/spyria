mock_provider "google" {
  mock_resource "google_compute_network" {
    defaults = { id = "projects/project/global/networks/spyria" }
  }
  mock_resource "google_compute_subnetwork" {
    defaults = { id = "projects/project/regions/europe-west1/subnetworks/spyria" }
  }
  mock_resource "google_sql_database_instance" {
    defaults = { private_ip_address = "10.50.0.3", dns_name = "", dns_names = [{ connection_type = "PRIVATE_SERVICES_ACCESS", dns_scope = "INSTANCE", name = "a1b2c3.europe-west1.sql.goog." }], server_ca_cert = [{ cert = "-----BEGIN CERTIFICATE-----\nCAS\n-----END CERTIFICATE-----\n", common_name = "Google Cloud SQL Server CA", create_time = "2026-01-01T00:00:00Z", expiration_time = "2036-01-01T00:00:00Z", sha1_fingerprint = "00" }] }
  }
  mock_resource "google_compute_global_address" {
    defaults = { address = "203.0.113.10" }
  }
  mock_resource "google_service_account" {
    defaults = { email = "spyria-services@project.iam.gserviceaccount.com" }
  }
  mock_resource "google_compute_instance_template" {
    defaults = { id = "projects/project/global/instanceTemplates/spyria-created-host" }
  }
  mock_resource "google_project_iam_custom_role" {
    defaults = { id = "projects/project/roles/spyria_created_hosts" }
  }
}

variables {
  hostname       = "spyria.example.com"
  spyria_version = "1.2.0"
  project        = "project"
}

run "the_control_plane_runs_one_always_allocated_server_behind_the_load_balancer_and_keeps_the_rest_internal" {
  command = apply
  assert {
    condition     = google_cloud_run_v2_service.server.template[0].scaling[0].min_instance_count == 1 && google_cloud_run_v2_service.server.template[0].scaling[0].max_instance_count == 1
    error_message = "Exactly one server instance runs"
  }
  assert {
    condition     = !google_cloud_run_v2_service.server.template[0].containers[0].resources[0].cpu_idle && google_cloud_run_v2_service.server.template[0].session_affinity && google_cloud_run_v2_service.server.template[0].timeout == "3600s"
    error_message = "The server keeps its CPU between requests, keeps a client on one instance and holds WebSockets for an hour"
  }
  assert {
    condition     = google_cloud_run_v2_service.server.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" && google_cloud_run_v2_service.server.default_uri_disabled && [for container in google_cloud_run_v2_service.server.template[0].containers : container.name if length(container.ports) > 0] == ["server"] && toset([for container in google_cloud_run_v2_service.server.template[0].containers : container.name]) == toset(["server", "zero-cache", "configure", "gateway"])
    error_message = "Spyria answers only through the load balancer: the server has no run.app address, and zero-cache and the gateway run beside it on localhost with no address of their own"
  }
  assert {
    condition     = google_sql_user.spyria.deletion_policy == "ABANDON" && google_service_networking_connection.database.deletion_policy == "ABANDON" && google_sql_database_instance.postgres.settings[0].deletion_protection_enabled && !google_sql_database_instance.postgres.deletion_protection && google_sql_database_instance.postgres.database_version == "POSTGRES_18" && one([for flag in google_sql_database_instance.postgres.settings[0].database_flags : flag.value if flag.name == "cloudsql.logical_decoding"]) == "on" && !google_sql_database_instance.postgres.settings[0].ip_configuration[0].ipv4_enabled
    error_message = "Postgres 18 with logical decoding, on a private address alone"
  }
  assert {
    condition     = one([for flag in google_sql_database_instance.postgres.settings[0].database_flags : flag.value if flag.name == "ssl_min_protocol_version"]) == "TLSv1.3"
    error_message = "Postgres accepts TLS 1.3 connections only"
  }
  assert {
    condition     = tolist(one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "gateway"]).depends_on) == tolist(["configure"]) && tolist(one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "zero-cache"]).depends_on) == tolist(["server", "configure"])
    error_message = "The gateway starts once its configuration and database exist, and zero-cache once the server has migrated the database and configure has granted replication"
  }
  assert {
    condition     = google_cloud_run_v2_service.server.template[0].containers[0].image == "europe-west1-docker.pkg.dev/project/spyria-ghcr/camil-h/spyria-server:1.2.0" && google_artifact_registry_repository.ghcr.mode == "REMOTE_REPOSITORY"
    error_message = "Cloud Run pulls the published images through an Artifact Registry mirror of ghcr.io"
  }
  assert {
    condition     = google_compute_subnetwork.main.private_ip_google_access && output.runtime_host_subnet_id == google_compute_subnetwork.hosts.id && module.settings.server_environment.SPYRIA_ZERO_URL == "http://localhost:4848" && module.settings.server_environment.SPYRIA_GATEWAY_URL == "http://localhost:8080"
    error_message = "The server reaches Google's APIs privately and its sidecars on localhost; runtime hosts get a subnetwork of their own"
  }
  assert {
    condition     = google_cloud_run_v2_service.server.template[0].timeout == "3600s" && one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "server"]).startup_probe[0].http_get[0].path == "/health/live" && module.settings.server_environment.SPYRIA_TRUSTED_PROXY == "x-forwarded-for:2"
    error_message = "Streamed model calls last up to an hour, the platform judges the server by its own liveness, and rate limits key on the client behind Google's load balancer"
  }
  assert {
    condition     = module.settings.zero_environment.ZERO_QUERY_URL == "http://localhost:3000/api/query" && module.settings.zero_environment.ZERO_MUTATE_URL == "http://localhost:3000/api/mutate"
    error_message = "zero-cache calls the server beside it on localhost"
  }
  assert {
    condition     = !contains(keys(google_secret_manager_secret.setting), "SPYRIA_GOOGLE_CLIENT_SECRET") && !contains(keys(google_secret_manager_secret.setting), "SPYRIA_OIDC_CLIENT_SECRET") && !contains(keys(google_secret_manager_secret.setting), "SPYRIA_SMTP_URL") && contains(keys(google_secret_manager_secret.setting), "SPYRIA_SECRETS_KEY")
    error_message = "Set secrets live in Secret Manager; unset optional ones are left out"
  }
  assert {
    condition     = startswith(output.setup_link, "https://spyria.example.com/?setup=")
    error_message = "The setup link carries the setup token"
  }
  assert {
    condition     = one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "zero-cache"]).startup_probe[0].tcp_socket[0].port == 4848 && one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "zero-cache"]).startup_probe[0].period_seconds * one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "zero-cache"]).startup_probe[0].failure_threshold == 600
    error_message = "zero-cache gets the 10 minutes Cloud Run allows at most for its first sync before restarting it"
  }
  assert {
    condition     = google_compute_router_nat.main.enable_dynamic_port_allocation && google_compute_router_nat.main.min_ports_per_vm >= 1024
    error_message = "Streamed model calls from the gateway, which leave through Cloud NAT, get enough ports for many at once"
  }
  assert {
    condition     = google_sql_database_instance.postgres.settings[0].ip_configuration[0].server_ca_mode == "GOOGLE_MANAGED_CAS_CA" && google_dns_record_set.database.name == "a1b2c3.europe-west1.sql.goog." && google_dns_record_set.database.rrdatas == tolist(["10.50.0.3"]) && jsondecode(module.settings.gateway_environment.BIFROST_CONFIG).config_store.config.host == "a1b2c3.europe-west1.sql.goog."
    error_message = "Clients reach Cloud SQL by the DNS name its shared-CA certificate carries, resolved privately to its address, so they can check that name"
  }
  assert {
    condition     = module.settings.database_ca_environment.SPYRIA_DATABASE_CA == google_sql_database_instance.postgres.server_ca_cert[0].cert && alltrue([for container in google_cloud_run_v2_service.server.template[0].containers : contains([for mount in container.volume_mounts : mount.mount_path], "/database-ca")]) && tolist(one([for container in google_cloud_run_v2_service.server.template[0].containers : container if container.name == "server"]).depends_on) == tolist(["configure"])
    error_message = "configure writes the instance CA to a volume every container reads, and the server starts after it"
  }
  assert {
    condition     = google_compute_ssl_policy.tls13.min_tls_version == "TLS_1_3" && google_compute_ssl_policy.tls13.profile == "RESTRICTED" && google_compute_target_https_proxy.https.ssl_policy == google_compute_ssl_policy.tls13.id
    error_message = "The load balancer accepts TLS 1.3 only"
  }
}

run "the_small_size_runs_on_two_vcpu_in_all_with_a_one_vcpu_database_that_allows_200_connections" {
  command = apply
  variables {
    size = "small"
  }
  assert {
    condition     = sum([for container in google_cloud_run_v2_service.server.template[0].containers : tonumber(container.resources[0].limits.cpu)]) == 2 && { for container in google_cloud_run_v2_service.server.template[0].containers : container.name => container.resources[0].limits.cpu } == { server = "1", zero-cache = "0.5", gateway = "0.25", configure = "0.25" }
    error_message = "A small server instance holds 2 vCPU in all: 1 for the server, half for zero-cache and a quarter each for the gateway and its configuration"
  }
  assert {
    condition     = google_sql_database_instance.postgres.settings[0].tier == "db-custom-1-3840" && one([for flag in google_sql_database_instance.postgres.settings[0].database_flags : flag.value if flag.name == "max_connections"]) == "200"
    error_message = "A small database has 1 vCPU and 3.75 GB, and allows 200 connections so two server revisions fit during an upgrade"
  }
}

run "the_medium_size_keeps_whole_vcpus_and_the_database_default_connections" {
  command = apply
  variables {
    size = "medium"
  }
  assert {
    condition     = sum([for container in google_cloud_run_v2_service.server.template[0].containers : tonumber(container.resources[0].limits.cpu)]) == 6 && google_sql_database_instance.postgres.settings[0].tier == "db-custom-4-15360" && length([for flag in google_sql_database_instance.postgres.settings[0].database_flags : flag if flag.name == "max_connections"]) == 0
    error_message = "A medium server instance holds 6 vCPU, and its database keeps Cloud SQL's default connections"
  }
}

run "the_image_mirror_keeps_the_3_latest_versions_of_each_image_and_deletes_the_rest_after_30_days" {
  command = apply
  assert {
    condition     = !google_artifact_registry_repository.ghcr.cleanup_policy_dry_run && { for policy in google_artifact_registry_repository.ghcr.cleanup_policies : policy.id => policy.action } == { keep-recent-versions = "KEEP", delete-older-versions = "DELETE" } && one([for policy in google_artifact_registry_repository.ghcr.cleanup_policies : policy.most_recent_versions[0].keep_count if policy.id == "keep-recent-versions"]) == 3 && one([for policy in google_artifact_registry_repository.ghcr.cleanup_policies : policy.condition[0].older_than if policy.id == "delete-older-versions"]) == "2592000s"
    error_message = "The ghcr.io mirror keeps the 3 latest versions of each image and deletes older ones after 30 days, so it stops growing with every release"
  }
}

run "it_names_the_record_to_create_at_any_dns_provider" {
  command = apply
  assert {
    condition     = length(output.dns_records) == 1 && output.dns_records[0].value == "203.0.113.10" && output.dns_records[0].type == "A"
    error_message = "The hostname must point at the load balancer's address"
  }
  assert {
    condition     = google_compute_managed_ssl_certificate.hostname.name == "spyria-${substr(sha1(var.hostname), 0, 8)}" && google_compute_managed_ssl_certificate.hostname.name != "spyria"
    error_message = "The certificate is named after its hostname, so a new hostname gets a new certificate before the old one is released"
  }
}

run "an_oidc_app_for_accounts_reaches_the_server_with_its_secret_in_secret_manager" {
  command = apply
  variables {
    oidc_issuer        = "https://login.example.com"
    oidc_client_id     = "spyria"
    oidc_client_secret = "oidc-secret"
  }
  assert {
    condition     = contains(keys(google_secret_manager_secret.setting), "SPYRIA_OIDC_CLIENT_SECRET") && module.settings.server_environment.SPYRIA_OIDC_ISSUER == "https://login.example.com" && module.settings.server_environment.SPYRIA_OIDC_CLIENT_ID == "spyria"
    error_message = "The server gets the OIDC app's issuer and client id as settings and its secret from Secret Manager"
  }
}

run "an_oidc_app_takes_its_issuer_client_id_and_secret_together" {
  command = plan
  variables {
    oidc_issuer    = "https://login.example.com"
    oidc_client_id = "spyria"
  }
  expect_failures = [var.oidc_client_secret]
}

run "email_sending_gives_the_server_its_from_address_and_its_smtp_url_as_a_secret" {
  command = apply
  variables {
    mail_from = "Spyria <no-reply@example.com>"
    smtp_url  = "smtps://resend:smtp-secret@smtp.resend.com:465"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_MAIL_FROM == "Spyria <no-reply@example.com>" && contains(keys(google_secret_manager_secret.setting), "SPYRIA_SMTP_URL")
    error_message = "The server gets the from address as a setting and the SMTP URL from Secret Manager"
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

run "every_service_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it" {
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
    condition = alltrue([for container in google_cloud_run_v2_service.server.template[0].containers :
    contains([for env in container.env : env.value if env.name == "SPYRIA_SECRETS_DIGEST"], output.secrets_digest)])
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
    after  = run.every_service_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it.secrets_digest
  }
  assert {
    condition     = var.before != var.after
    error_message = "A changed secret value changes the digest every service carries"
  }
}

run "the_same_values_applied_again" {
  command = apply
  module {
    source = "../../gcp/control-plane"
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

run "without_a_state_backend_there_is_no_upgrade_job" {
  command = apply

  assert {
    condition     = length(google_cloud_run_v2_job.upgrade) == 0 && length(google_cloud_run_v2_job_iam_member.server_starts_upgrades) == 0
    error_message = "No upgrade job without a state backend"
  }
  assert {
    condition     = length(google_compute_instance_template.created_host) == 0 && length(google_project_iam_custom_role.manages_created_hosts) == 0 && length(google_project_iam_member.services_manage_created_hosts) == 0 && length(google_compute_subnetwork_iam_member.services_use_the_hosts_subnetwork) == 0
    error_message = "Without the upgrade job no workspace creates hosts, whatever created_hosts says"
  }
  assert {
    condition     = !anytrue([for env in google_cloud_run_v2_service.server.template[0].containers[0].env : contains(["SPYRIA_MACHINE_CLOUD", "SPYRIA_CREATED_HOSTS"], env.name)])
    error_message = "Without created hosts the server is told of no machine cloud and no limit"
  }
}

run "with_a_state_backend_the_upgrade_job_runs_the_mirrored_updater_image_and_the_server_may_start_it" {
  command = apply

  variables {
    upgrade = {
      backend   = { bucket = "project-spyria-state", prefix = "spyria.example.com" }
      variables = { hostname = "spyria.example.com", size = "small" }
    }
  }

  assert {
    condition     = endswith(google_cloud_run_v2_job.upgrade[0].template[0].template[0].containers[0].image, "/camil-h/spyria-updater:1.2.0") && google_cloud_run_v2_job.upgrade[0].template[0].template[0].containers[0].args == tolist(["cloud-upgrade", "gcp"])
    error_message = "The upgrade job runs the updater image of the running version through the registry mirror"
  }
  assert {
    condition     = google_cloud_run_v2_job_iam_member.server_starts_upgrades[0].member == "serviceAccount:spyria-services@project.iam.gserviceaccount.com"
    error_message = "The services account may start the upgrade job"
  }
  assert {
    condition     = google_cloud_run_v2_job_iam_member.server_starts_upgrades[0].role == google_project_iam_custom_role.starts_upgrades[0].id && toset(google_project_iam_custom_role.starts_upgrades[0].permissions) == toset(["run.jobs.get", "run.jobs.run", "run.executions.get", "run.executions.list"])
    error_message = "The services account runs the upgrade job only as it is defined: without run.jobs.runWithOverrides it cannot change the job's image, arguments or environment"
  }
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

run "with_the_upgrade_job_each_workspace_may_create_a_host_from_the_deployment_instance_template" {
  command = apply

  variables {
    upgrade = {
      backend   = { bucket = "project-spyria-state", prefix = "spyria.example.com" }
      variables = { hostname = "spyria.example.com" }
    }
  }

  assert {
    condition     = jsondecode(one([for env in google_cloud_run_v2_service.server.template[0].containers[0].env : env.value if env.name == "SPYRIA_MACHINE_CLOUD"])) == { cloud = "gcp", project = "project", zone = "europe-west1-b", instanceTemplate = "projects/project/global/instanceTemplates/spyria-created-host" } && one([for env in google_cloud_run_v2_service.server.template[0].containers[0].env : env.value if env.name == "SPYRIA_CREATED_HOSTS"]) == "1"
    error_message = "The server is told the instance template and zone to create hosts in, and that each workspace may create one"
  }
  assert {
    condition     = google_compute_instance_template.created_host[0].name == "spyria-created-host" && google_compute_instance_template.created_host[0].disk[0].source_image == "ubuntu-os-cloud/ubuntu-2404-lts-amd64" && google_compute_instance_template.created_host[0].disk[0].disk_size_gb == 100 && google_compute_instance_template.created_host[0].disk[0].disk_type == "pd-balanced" && google_compute_instance_template.created_host[0].disk[0].auto_delete && google_compute_instance_template.created_host[0].disk[0].disk_name == null && google_compute_instance_template.created_host[0].shielded_instance_config[0].enable_secure_boot
    error_message = "A created host starts like the install host: Ubuntu 24.04 on a 100 GB balanced disk with secure boot, the disk named after the VM and deleted with it"
  }
  assert {
    condition     = length(google_compute_instance_template.created_host[0].service_account) == 0 && google_compute_instance_template.created_host[0].network_interface[0].subnetwork == google_compute_subnetwork.hosts.id && length(google_compute_instance_template.created_host[0].network_interface[0].access_config) == 0 && google_compute_instance_template.created_host[0].tags == toset(["spyria-created-host"]) && google_compute_firewall.created_host_iap_ssh[0].target_tags == toset(["spyria-created-host"])
    error_message = "A created host runs with no service account, in the runtime hosts' subnetwork with no public address, reachable only through Identity-Aware Proxy"
  }
  assert {
    condition     = google_project_iam_member.services_manage_created_hosts[0].member == "serviceAccount:spyria-services@project.iam.gserviceaccount.com" && google_project_iam_member.services_manage_created_hosts[0].condition[0].expression == "(resource.type == 'compute.googleapis.com/Disk' && resource.name.extract('/disks/{name}').startsWith('spyria-created-')) || (resource.type == 'compute.googleapis.com/Instance' && resource.name.extract('/instances/{name}').startsWith('spyria-created-')) || (resource.type != 'compute.googleapis.com/Disk' && resource.type != 'compute.googleapis.com/Instance')"
    error_message = "The services account manages only instances and disks named spyria-created-"
  }
  assert {
    condition     = toset(google_project_iam_custom_role.manages_created_hosts[0].permissions) == toset(["compute.instances.create", "compute.instances.get", "compute.instances.setMetadata", "compute.instances.setLabels", "compute.instances.setTags", "compute.instances.start", "compute.instances.stop", "compute.instances.setMachineType", "compute.instances.delete", "compute.disks.create", "compute.disks.delete", "compute.zoneOperations.get"]) && toset(google_project_iam_custom_role.lists_instances[0].permissions) == toset(["compute.instances.list"]) && toset(google_project_iam_custom_role.builds_created_hosts[0].permissions) == toset(["compute.instanceTemplates.useReadOnly", "compute.subnetworks.use"])
    error_message = "The roles hold only the instance and disk rights created hosts need, and the right to list instances, use the template and the subnetwork"
  }
  assert {
    condition     = google_compute_subnetwork_iam_member.services_use_the_hosts_subnetwork[0].subnetwork == google_compute_subnetwork.hosts.name && google_compute_subnetwork_iam_member.services_use_the_hosts_subnetwork[0].project == "project" && google_compute_instance_template_iam_member.services_use_the_template[0].name == "spyria-created-host"
    error_message = "The services account uses the subnetwork and the template on those resources alone"
  }
  assert {
    condition     = !anytrue([for role in setunion(google_project_iam_custom_role.manages_created_hosts[0].permissions, google_project_iam_custom_role.lists_instances[0].permissions, google_project_iam_custom_role.builds_created_hosts[0].permissions) : startswith(role, "iam.") || role == "compute.instances.setServiceAccount"])
    error_message = "The server never gets to act as a service account through created hosts"
  }
}

run "with_the_upgrade_job_and_no_created_hosts_the_server_creates_none_but_still_manages_those_it_created" {
  command = apply

  variables {
    created_hosts = 0
    upgrade = {
      backend   = { bucket = "project-spyria-state", prefix = "spyria.example.com" }
      variables = { hostname = "spyria.example.com" }
    }
  }

  assert {
    condition     = length(google_compute_instance_template.created_host) == 1 && length(google_project_iam_member.services_manage_created_hosts) == 1 && anytrue([for env in google_cloud_run_v2_service.server.template[0].containers[0].env : env.name == "SPYRIA_MACHINE_CLOUD"]) && anytrue([for env in google_cloud_run_v2_service.server.template[0].containers[0].env : env.name == "SPYRIA_CREATED_HOSTS" && env.value == "0"])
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

run "a_deployment_name_never_holds_the_created_hosts_prefix_of_another" {
  command = plan
  variables {
    name = "spyria-created"
  }
  expect_failures = [var.name]
}

run "billing_is_off_unless_the_setup_turned_it_on" {
  command = plan
  assert {
    condition     = module.settings.server_environment.SPYRIA_BILLING == "off" && !contains(keys(google_secret_manager_secret.setting), "SPYRIA_STRIPE_SECRET_KEY") && !contains(keys(google_secret_manager_secret.setting), "SPYRIA_STRIPE_WEBHOOK_SECRET")
    error_message = "Without billing, every workspace has every feature and no limit, and no Stripe secret is stored"
  }
}

run "billing_through_stripe_gives_the_server_its_lookup_keys_as_settings_and_its_keys_as_secrets_the_upgrade_job_reads_too" {
  command = apply
  variables {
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
      backend   = { bucket = "project-spyria-state", prefix = "spyria.example.com" }
      variables = { hostname = "spyria.example.com", billing = "stripe" }
    }
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_BILLING == "stripe" && module.settings.server_environment.SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY == "spyria-team-monthly" && module.settings.server_environment.SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY == "spyria-team-yearly" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY == "spyria-runtime-small" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY == "spyria-runtime-medium" && module.settings.server_environment.SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY == "spyria-runtime-large" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_SMALL == "40" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_MEDIUM == "20" && module.settings.server_environment.SPYRIA_RUNTIME_HOURS_LARGE == "7.5" && module.settings.server_environment.SPYRIA_RUNTIME_TRIAL_DAYS == "14"
    error_message = "The server gets billing, the lookup keys of the Team and runtime prices and the hours of each size a Team workspace includes and its trial days as settings"
  }
  assert {
    condition     = contains(keys(google_secret_manager_secret.setting), "SPYRIA_STRIPE_SECRET_KEY") && contains(keys(google_secret_manager_secret.setting), "SPYRIA_STRIPE_WEBHOOK_SECRET")
    error_message = "The Stripe secret key and webhook signing secret live in Secret Manager"
  }
  assert {
    condition     = length(setsubtract(["TF_VAR_stripe_secret_key", "TF_VAR_stripe_webhook_secret"], [for env in google_cloud_run_v2_job.upgrade[0].template[0].template[0].containers[0].env : env.name if length(env.value_source) > 0])) == 0 && contains([for env in google_cloud_run_v2_job.upgrade[0].template[0].template[0].containers[0].env : env.name if env.value == "stripe"], "TF_VAR_billing")
    error_message = "The upgrade job applies billing again, with the Stripe secrets from Secret Manager"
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
