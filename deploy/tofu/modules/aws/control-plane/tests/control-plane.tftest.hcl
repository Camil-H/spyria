mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-west-1a", "eu-west-1b", "eu-west-1c"] }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-west-1" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_resource "aws_db_instance" {
    defaults = { address = "spyria.abc.eu-west-1.rds.amazonaws.com", port = 5432 }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:spyria/settings-abc" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:eu-west-1:123456789012:certificate/abc", domain_validation_options = [{ domain_name = "spyria.example.com", resource_record_name = "_abc.spyria.example.com.", resource_record_type = "CNAME", resource_record_value = "_xyz.acm-validations.aws." }] }
  }
  mock_resource "aws_lb" {
    defaults = { dns_name = "spyria-123.eu-west-1.elb.amazonaws.com", zone_id = "ZLB", arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/spyria/abc" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:listener/app/spyria/abc/def" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/spyria-server/abc" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/spyria-task-execution" }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = { arn = "arn:aws:servicediscovery:eu-west-1:123456789012:service/srv-abc" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/spyria:1" }
  }
}

mock_provider "http" {
  mock_data "http" {
    defaults = { status_code = 200, response_body = "-----BEGIN CERTIFICATE-----\nRDS\n-----END CERTIFICATE-----\n" }
  }
}

variables {
  hostname       = "spyria.example.com"
  spyria_version = "1.2.0"
}

run "the_control_plane_runs_one_server_behind_the_load_balancer_and_keeps_the_rest_internal" {
  command = apply

  assert {
    condition     = output.origin_url == "https://spyria.example.com"
    error_message = "The origin is the hostname over HTTPS"
  }
  assert {
    condition     = startswith(output.setup_link, "https://spyria.example.com/?setup=") && length(output.setup_link) > 70
    error_message = "The setup link carries the setup token"
  }
  assert {
    condition     = can(regex("^[0-9a-f]{128}$", output.workspace_link_key))
    error_message = "The workspace link key is a SHA-512 of the token secret, as the server derives it"
  }
  assert {
    condition     = can(regex("^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$", output.install_host_token))
    error_message = "The install code has the claim code alphabet the server accepts"
  }
  assert {
    condition     = output.install_host_claim_url == "https://spyria.example.com/h/${output.install_host_token}"
    error_message = "The claim URL of a runtime host names the install code"
  }
  assert {
    condition     = alltrue([for service in aws_ecs_service.service : service.desired_count == 1 && service.deployment_maximum_percent == 100])
    error_message = "Each service runs exactly one task, never two at once"
  }
  assert {
    condition     = length(aws_ecs_service.service["server"].load_balancer) == 1 && length(aws_ecs_service.service["gateway"].load_balancer) == 0 && length(aws_ecs_service.service["zero-cache"].load_balancer) == 0
    error_message = "Only the server is behind the load balancer: the gateway and zero-cache are reachable inside the network alone"
  }
  assert {
    condition     = aws_lb.main.idle_timeout == 3600
    error_message = "Long-lived WebSockets need the load balancer to keep idle connections for an hour"
  }
  assert {
    condition     = one([for parameter in aws_db_parameter_group.postgres.parameter : parameter.value if parameter.name == "rds.logical_replication"]) == "1"
    error_message = "zero-cache needs logical replication"
  }
  assert {
    condition     = one([for parameter in aws_db_parameter_group.postgres.parameter : parameter.value if parameter.name == "ssl_min_protocol_version"]) == "TLSv1.3"
    error_message = "Postgres accepts TLS 1.3 connections only"
  }
  assert {
    condition     = aws_db_instance.postgres.engine_version == "18" && aws_db_instance.postgres.deletion_protection
    error_message = "Postgres 18, protected from deletion"
  }
  assert {
    condition     = aws_db_instance.postgres.ca_cert_identifier == "rds-ca-ecc384-g1"
    error_message = "Postgres serves a P-384 certificate (decision 0041), not the RSA one AWS picks by default"
  }
  assert {
    condition     = aws_db_instance.postgres.storage_type == "gp3" && aws_db_instance.postgres.copy_tags_to_snapshot
    error_message = "Postgres stores on gp3 and its snapshots carry its tags"
  }
  assert {
    condition     = aws_lb.main.drop_invalid_header_fields
    error_message = "The load balancer drops header fields that are not valid HTTP"
  }
  assert {
    condition = alltrue([for definition in [aws_ecs_task_definition.server, aws_ecs_task_definition.zero, aws_ecs_task_definition.gateway] :
    definition.runtime_platform[0].cpu_architecture == "ARM64"])
    error_message = "Every task runs on Graviton"
  }
  assert {
    condition = alltrue([for definition in [aws_ecs_task_definition.server, aws_ecs_task_definition.zero, aws_ecs_task_definition.gateway] :
    !strcontains(definition.container_definitions, module.secrets.values.secrets_key) && !strcontains(definition.container_definitions, module.secrets.values.database_password)])
    error_message = "Secrets reach the tasks from Secrets Manager, never in a task definition"
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.server.container_definitions, "\"condition\":\"SUCCESS\"") && strcontains(aws_ecs_task_definition.server.container_definitions, "\"migrate\"")
    error_message = "The server starts only once its migrations succeeded"
  }
  assert {
    condition     = aws_ecs_task_definition.zero.ephemeral_storage[0].size_in_gib == 40 && strcontains(aws_ecs_task_definition.zero.container_definitions, "\"containerPath\":\"/data\"")
    error_message = "zero-cache keeps its SQLite replica on the task's local storage, which network file systems cannot hold"
  }
  assert {
    condition     = one([for container in jsondecode(aws_ecs_task_definition.zero.container_definitions) : container.essential if container.name == "wait-for-database"]) == false && one([for container in jsondecode(aws_ecs_task_definition.zero.container_definitions) : container.dependsOn if container.name == "zero-cache"]) == [{ containerName = "wait-for-database", condition = "SUCCESS" }] && strcontains(join(" ", one([for container in jsondecode(aws_ecs_task_definition.zero.container_definitions) : container.command if container.name == "wait-for-database"])), "pg_publication where pubname = 'spyria_zero'")
    error_message = "zero-cache starts only once the migrations created its publication and its role may replicate, since its service starts apart from the server's"
  }
  assert {
    condition     = aws_iam_role_policy_attachment.execution.policy_arn == "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
    error_message = "The execution policy is named in the partition the module runs in"
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.server.container_definitions, "ghcr.io/camil-h/spyria-server:1.2.0")
    error_message = "The server runs the published image of the version"
  }
  assert {
    condition     = output.dns_records == [{ name = "spyria.example.com", type = "CNAME", value = "spyria-123.eu-west-1.elb.amazonaws.com" }, { name = "_abc.spyria.example.com", type = "CNAME", value = "_xyz.acm-validations.aws" }]
    error_message = "The records to create at any DNS provider are the hostname, pointing at the load balancer, and the validation record of its certificate"
  }
  assert {
    condition     = length(aws_lb_listener.https) == 0 && length(aws_acm_certificate_validation.main) == 0 && aws_acm_certificate.main.validation_method == "DNS"
    error_message = "Before the hostname is bound, the module requests the certificate but neither waits for it nor serves HTTPS, since a listener needs an issued certificate"
  }
  assert {
    condition     = one(aws_lb_listener_rule.health_until_bound[0].condition).path_pattern[0].values == toset(["/health/live"]) && aws_lb_listener.http.default_action[0].type == "redirect"
    error_message = "Until HTTPS is served, port 80 forwards only the liveness check, which ECS needs to attach the server, and redirects the rest"
  }
  assert {
    condition     = jsondecode(module.settings.gateway_environment.BIFROST_CONFIG).config_store.config.host == "spyria.abc.eu-west-1.rds.amazonaws.com" && jsondecode(module.settings.gateway_environment.BIFROST_CONFIG).config_store.config.ssl_mode == "verify-full" && module.settings.database_ca_environment.SPYRIA_DATABASE_CA == data.http.database_ca.response_body && data.http.database_ca.url == "https://truststore.pki.rds.amazonaws.com/eu-west-1/eu-west-1-bundle.pem" && one([for container in jsondecode(aws_ecs_task_definition.server.container_definitions) : container.dependsOn if container.name == "migrate"]) == [{ containerName = "database-ca", condition = "SUCCESS" }] && alltrue([for task in [aws_ecs_task_definition.server, aws_ecs_task_definition.zero, aws_ecs_task_definition.gateway] : alltrue([for container in jsondecode(task.container_definitions) : contains([for mount in container.mountPoints : mount.containerPath], "/database-ca")])])
    error_message = "Every container checks the database certificate and its name against the RDS CA bundle of the region, which each task writes to a volume before anything connects"
  }
}

run "once_the_hostname_is_bound_it_serves_https_with_the_issued_certificate" {
  command = apply
  variables {
    binds_hostname = true
  }
  assert {
    condition     = aws_lb_listener.https[0].certificate_arn == aws_acm_certificate.main.arn && aws_acm_certificate_validation.main[0].certificate_arn == aws_acm_certificate.main.arn
    error_message = "The HTTPS listener serves the certificate once ACM issued it"
  }
  assert {
    condition     = aws_lb_listener.https[0].ssl_policy == "ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07" && aws_acm_certificate.main.key_algorithm == "EC_secp384r1"
    error_message = "The HTTPS listener follows CNSA 2.0: TLS 1.3 only, AES-256, ML-KEM-1024 with P-384 as the only classical fallback, and a P-384 certificate"
  }
  assert {
    condition     = length(aws_lb_listener_rule.health_until_bound) == 0 && length(output.dns_records) == 2
    error_message = "Once HTTPS is served, port 80 only redirects, and the records stay the same"
  }
}

run "it_refuses_an_oidc_app_without_its_client_and_a_bad_name" {
  command = plan
  variables {
    oidc_issuer = "https://login.example.com"
    name        = "Spyria Prod"
  }
  expect_failures = [var.oidc_client_secret, var.name]
}

run "email_sending_gives_the_server_its_from_address_and_its_smtp_url_as_a_secret" {
  command = apply
  variables {
    mail_from = "Spyria <no-reply@example.com>"
    smtp_url  = "smtps://resend:smtp-secret@smtp.resend.com:465"
  }
  assert {
    condition     = module.settings.server_environment.SPYRIA_MAIL_FROM == "Spyria <no-reply@example.com>" && contains([for secret in one([for container in jsondecode(aws_ecs_task_definition.server.container_definitions) : container.secrets if container.name == "server"]) : secret.name], "SPYRIA_SMTP_URL") && !strcontains(aws_ecs_task_definition.server.container_definitions, "smtp-secret")
    error_message = "The server gets the from address as a setting and the SMTP URL from Secrets Manager"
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

run "every_task_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it" {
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
    condition = alltrue([for definition in [aws_ecs_task_definition.server, aws_ecs_task_definition.zero, aws_ecs_task_definition.gateway] :
    strcontains(definition.container_definitions, output.secrets_digest)])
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
    after  = run.every_task_carries_a_digest_of_its_secret_values_so_a_changed_secret_restarts_it.secrets_digest
  }
  assert {
    condition     = var.before != var.after
    error_message = "A changed secret value changes the digest every service carries"
  }
}

run "the_same_values_applied_again" {
  command = apply
  module {
    source = "../../aws/control-plane"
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

run "a_larger_size_gives_the_server_and_zero_cache_more_cpu_and_memory" {
  command = plan
  variables {
    size = "large"
  }
  assert {
    condition     = aws_ecs_task_definition.server.cpu == "4096" && aws_ecs_task_definition.server.memory == "8192" && aws_ecs_task_definition.zero.cpu == "4096" && aws_ecs_task_definition.zero.memory == "8192"
    error_message = "size sets the CPU and memory of the server and zero-cache"
  }
}

run "without_a_state_backend_the_control_plane_has_no_upgrade_job_and_the_server_no_role" {
  command = apply

  assert {
    condition     = length(aws_ecs_task_definition.upgrade) == 0 && length(aws_iam_role.server) == 0
    error_message = "No upgrade job without a state backend"
  }
  assert {
    condition     = aws_ecs_task_definition.server.task_role_arn == null
    error_message = "The server has no AWS identity without the upgrade job"
  }
}

run "with_a_state_backend_the_server_may_start_the_upgrade_job_which_applies_the_same_variables" {
  command = apply

  variables {
    upgrade = {
      backend   = { bucket = "spyria-state", key = "spyria.example.com/terraform.tfstate", region = "eu-west-1" }
      variables = { hostname = "spyria.example.com", size = "small" }
    }
  }

  assert {
    condition     = length(aws_ecs_task_definition.upgrade) == 1 && aws_ecs_task_definition.upgrade[0].family == "spyria-upgrade"
    error_message = "The upgrade job is a task definition of its own"
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.upgrade[0].container_definitions)[0].image == "ghcr.io/camil-h/spyria-updater:1.2.0" && jsondecode(aws_ecs_task_definition.upgrade[0].container_definitions)[0].command == ["cloud-upgrade", "aws"]
    error_message = "The upgrade job runs the updater image of the running version"
  }
  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.upgrade[0].container_definitions)[0].environment, { name = "TF_VAR_spyria_version", value = "1.2.0" }) && contains(jsondecode(aws_ecs_task_definition.upgrade[0].container_definitions)[0].environment, { name = "TF_VAR_hostname", value = "spyria.example.com" })
    error_message = "The upgrade job applies the root variables again"
  }
  assert {
    condition     = aws_ecs_task_definition.server.task_role_arn == aws_iam_role.server[0].arn && can(regex("SPYRIA_UPGRADE_JOB", aws_ecs_task_definition.server.container_definitions))
    error_message = "The server gets a role of its own and is told how to start the job"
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
