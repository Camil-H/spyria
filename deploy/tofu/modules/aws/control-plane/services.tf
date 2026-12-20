locals {
  secret_values = merge(
    module.settings.server_secrets,
    module.settings.zero_secrets,
    module.settings.gateway_secrets,
  )
  log_options = {
    awslogs-group         = aws_cloudwatch_log_group.services.name
    awslogs-region        = data.aws_region.current.region
    awslogs-stream-prefix = var.name
  }
  secrets_digest          = { SPYRIA_SECRETS_DIGEST = nonsensitive(sha256(jsonencode(local.secret_values))) }
  database_ca_mount       = { sourceVolume = "database-ca", containerPath = module.settings.database_ca_directory }
  database_ca_environment = [for name, value in module.settings.database_ca_environment : { name = name, value = value }]
  environment_of = { for service, environment in {
    server  = merge(module.settings.server_environment, local.upgrades ? { SPYRIA_UPGRADE_JOB = local.upgrade_job } : {}, local.created_host_environment)
    zero    = module.settings.zero_environment
    gateway = module.settings.gateway_environment
  } : service => [for name, value in merge(environment, local.secrets_digest) : { name = name, value = value }] }
  secrets_of = { for service, names in {
    migrate        = ["DATABASE_URL"]
    server         = nonsensitive(keys(module.settings.server_secrets))
    zero           = nonsensitive(keys(module.settings.zero_secrets))
    zero_wait      = ["ZERO_UPSTREAM_DB"]
    gateway        = [for name in nonsensitive(keys(module.settings.gateway_secrets)) : name if name != "PGPASSWORD"]
    gateway_config = ["BIFROST_DB_PASSWORD", "PGPASSWORD"]
  } : service => [for name in names : { name = name, valueFrom = "${aws_secretsmanager_secret.settings.arn}:${name}::" }] }
}

resource "aws_secretsmanager_secret" "settings" {
  name                    = "${var.name}/settings"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret_version" "settings" {
  secret_id     = aws_secretsmanager_secret.settings.id
  secret_string = jsonencode(local.secret_values)
}

resource "aws_cloudwatch_log_group" "services" {
  name              = "/${var.name}/services"
  retention_in_days = 30
}

data "aws_iam_policy_document" "tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${var.name}-task-execution"
  assume_role_policy = data.aws_iam_policy_document.tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "read_settings" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.settings.arn]
  }
}

resource "aws_iam_role_policy" "read_settings" {
  name   = "read-settings"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.read_settings.json
}

resource "aws_ecs_cluster" "main" {
  name = var.name
}

resource "aws_service_discovery_private_dns_namespace" "internal" {
  name = local.namespace
  vpc  = aws_vpc.main.id
}

resource "aws_service_discovery_service" "service" {
  for_each = toset(["server", "zero-cache", "gateway"])
  name     = each.key
  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal.id
    routing_policy = "MULTIVALUE"
    dns_records {
      type = "A"
      ttl  = 10
    }
  }
}

resource "aws_ecs_task_definition" "server" {
  family                   = "${var.name}-server"
  requires_compatibilities = ["FARGATE"]
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  network_mode       = "awsvpc"
  cpu                = local.size.cpu
  memory             = local.size.memory
  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = local.upgrades ? aws_iam_role.server[0].arn : null
  volume {
    name = "database-ca"
  }
  container_definitions = jsonencode([
    {
      name             = "database-ca"
      image            = module.settings.postgres_client_image
      essential        = false
      entryPoint       = []
      command          = module.settings.database_ca_command
      environment      = local.database_ca_environment
      mountPoints      = [local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
    {
      name             = "migrate"
      image            = module.settings.server_image
      essential        = false
      command          = module.settings.migrate_command
      environment      = [for name, value in module.settings.migrate_environment : { name = name, value = value }]
      secrets          = local.secrets_of.migrate
      dependsOn        = [{ containerName = "database-ca", condition = "SUCCESS" }]
      mountPoints      = [local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
    {
      name             = "server"
      image            = module.settings.server_image
      essential        = true
      portMappings     = [{ containerPort = 3000, protocol = "tcp" }]
      environment      = local.environment_of.server
      secrets          = local.secrets_of.server
      dependsOn        = [{ containerName = "migrate", condition = "SUCCESS" }]
      mountPoints      = [local.database_ca_mount]
      stopTimeout      = 30
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
      healthCheck = {
        command     = ["CMD", "bun", "-e", "fetch('http://127.0.0.1:3000/health/live').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"]
        interval    = 10
        retries     = 6
        startPeriod = 90
      }
    },
  ])
}

resource "aws_ecs_task_definition" "zero" {
  family                   = "${var.name}-zero-cache"
  requires_compatibilities = ["FARGATE"]
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  network_mode       = "awsvpc"
  cpu                = local.size.zero_cpu
  memory             = local.size.zero_memory
  execution_role_arn = aws_iam_role.execution.arn
  ephemeral_storage {
    size_in_gib = 40
  }
  volume {
    name = "replica"
  }
  volume {
    name = "database-ca"
  }
  container_definitions = jsonencode([
    {
      name             = "wait-for-database"
      image            = module.settings.postgres_client_image
      essential        = false
      entryPoint       = []
      command          = module.settings.zero_wait_command
      environment      = local.database_ca_environment
      secrets          = local.secrets_of.zero_wait
      mountPoints      = [local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
    {
      name             = "zero-cache"
      image            = module.settings.zero_image
      essential        = true
      portMappings     = [{ containerPort = 4848, protocol = "tcp" }]
      environment      = local.environment_of.zero
      secrets          = local.secrets_of.zero
      dependsOn        = [{ containerName = "wait-for-database", condition = "SUCCESS" }]
      mountPoints      = [{ sourceVolume = "replica", containerPath = "/data" }, local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
  ])
}

resource "aws_ecs_task_definition" "gateway" {
  family                   = "${var.name}-gateway"
  requires_compatibilities = ["FARGATE"]
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  network_mode       = "awsvpc"
  cpu                = 512
  memory             = 1024
  execution_role_arn = aws_iam_role.execution.arn
  volume {
    name = "gateway-data"
  }
  volume {
    name = "database-ca"
  }
  container_definitions = jsonencode([
    {
      name             = "configure"
      image            = module.settings.postgres_client_image
      essential        = false
      entryPoint       = []
      command          = module.settings.gateway_config_command
      environment      = concat(local.environment_of.gateway, local.database_ca_environment)
      secrets          = local.secrets_of.gateway_config
      mountPoints      = [{ sourceVolume = "gateway-data", containerPath = "/app/data" }, local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
    {
      name             = "gateway"
      image            = module.settings.gateway_image
      essential        = true
      portMappings     = [{ containerPort = 8080, protocol = "tcp" }]
      environment      = local.environment_of.gateway
      secrets          = local.secrets_of.gateway
      dependsOn        = [{ containerName = "configure", condition = "SUCCESS" }]
      mountPoints      = [{ sourceVolume = "gateway-data", containerPath = "/app/data" }, local.database_ca_mount]
      logConfiguration = { logDriver = "awslogs", options = local.log_options }
    },
  ])
}

locals {
  ecs_services = {
    server     = { task = aws_ecs_task_definition.server.arn, registry = "server" }
    zero-cache = { task = aws_ecs_task_definition.zero.arn, registry = "zero-cache" }
    gateway    = { task = aws_ecs_task_definition.gateway.arn, registry = "gateway" }
  }
}

resource "aws_ecs_service" "service" {
  for_each                           = local.ecs_services
  name                               = each.key
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = each.value.task
  desired_count                      = 1
  launch_type                        = "FARGATE"
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0
  health_check_grace_period_seconds  = each.key == "server" ? 120 : null
  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.service[each.key].id]
    assign_public_ip = true
  }
  service_registries {
    registry_arn = aws_service_discovery_service.service[each.value.registry].arn
  }
  dynamic "load_balancer" {
    for_each = each.key == "server" ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.server.arn
      container_name   = "server"
      container_port   = 3000
    }
  }
  depends_on = [
    aws_lb_listener.https,
    aws_lb_listener_rule.health_until_bound,
    aws_secretsmanager_secret_version.settings,
    aws_iam_role_policy.read_settings,
    aws_iam_role_policy_attachment.execution,
  ]
}
