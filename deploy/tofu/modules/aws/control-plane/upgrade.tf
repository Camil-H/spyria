locals {
  upgrades       = var.upgrade != null
  upgrade_family = "${var.name}-upgrade"
  upgrade_job = local.upgrades ? jsonencode({
    cloud          = "aws"
    region         = data.aws_region.current.region
    cluster        = aws_ecs_cluster.main.name
    taskDefinition = local.upgrade_family
    subnets        = aws_subnet.public[*].id
    securityGroups = [aws_security_group.upgrade[0].id]
  }) : ""
  upgrade_secrets = {
    TF_VAR_google_client_secret    = "SPYRIA_GOOGLE_CLIENT_SECRET"
    TF_VAR_microsoft_client_secret = "SPYRIA_MICROSOFT_CLIENT_SECRET"
    TF_VAR_oidc_client_secret      = "SPYRIA_OIDC_CLIENT_SECRET"
    TF_VAR_smtp_url                = "SPYRIA_SMTP_URL"
    TF_VAR_stripe_secret_key       = "SPYRIA_STRIPE_SECRET_KEY"
    TF_VAR_stripe_webhook_secret   = "SPYRIA_STRIPE_WEBHOOK_SECRET"
  }
}

resource "aws_security_group" "upgrade" {
  count  = local.upgrades ? 1 : 0
  name   = "${var.name}-upgrade"
  vpc_id = aws_vpc.main.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "upgrade" {
  count              = local.upgrades ? 1 : 0
  name               = "${var.name}-upgrade"
  assume_role_policy = data.aws_iam_policy_document.tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "upgrade_applies" {
  count      = local.upgrades ? 1 : 0
  role       = aws_iam_role.upgrade[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess"
}

resource "aws_ecs_task_definition" "upgrade" {
  count                    = local.upgrades ? 1 : 0
  family                   = local.upgrade_family
  requires_compatibilities = ["FARGATE"]
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  network_mode       = "awsvpc"
  cpu                = 1024
  memory             = 2048
  execution_role_arn = aws_iam_role.execution.arn
  task_role_arn      = aws_iam_role.upgrade[0].arn
  container_definitions = jsonencode([
    {
      name      = "upgrade"
      image     = module.settings.updater_image
      essential = true
      command   = ["cloud-upgrade", "aws"]
      environment = concat(
        [for name, value in merge(var.upgrade.variables, { spyria_version = var.spyria_version }) : { name = "TF_VAR_${name}", value = value }],
        [{ name = "SPYRIA_STATE_BACKEND", value = jsonencode(var.upgrade.backend) }],
      )
      secrets          = [for name, key in local.upgrade_secrets : { name = name, valueFrom = "${aws_secretsmanager_secret.settings.arn}:${key}::" }]
      logConfiguration = { logDriver = "awslogs", options = merge(local.log_options, { awslogs-stream-prefix = "upgrade" }) }
    },
  ])
}

resource "aws_iam_role" "server" {
  count              = local.upgrades ? 1 : 0
  name               = "${var.name}-server"
  assume_role_policy = data.aws_iam_policy_document.tasks_assume.json
}

data "aws_iam_policy_document" "server_starts_upgrades" {
  count = local.upgrades ? 1 : 0
  statement {
    actions   = ["ecs:RunTask"]
    resources = ["arn:${data.aws_partition.current.partition}:ecs:${data.aws_region.current.region}:*:task-definition/${local.upgrade_family}:*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }
  statement {
    actions   = ["ecs:ListTasks", "ecs:DescribeTasks"]
    resources = ["*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }
  statement {
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.execution.arn, aws_iam_role.upgrade[0].arn]
  }
}

resource "aws_iam_role_policy" "server_starts_upgrades" {
  count  = local.upgrades ? 1 : 0
  name   = "start-upgrades"
  role   = aws_iam_role.server[0].id
  policy = data.aws_iam_policy_document.server_starts_upgrades[0].json
}
