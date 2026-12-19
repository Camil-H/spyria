locals {
  created_hosts               = local.upgrades ? var.created_hosts : 0
  manages_created_hosts       = local.upgrades
  created_host_instance_types = ["m7g.large", "m7g.xlarge", "m7g.2xlarge"]
  created_host_tag_keys       = ["spyria:created-host", "spyria:workspace", "spyria:host", "Name"]
  created_host_ec2_arn        = "arn:${data.aws_partition.current.partition}:ec2:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}"
  created_host_environment = local.manages_created_hosts ? {
    SPYRIA_MACHINE_CLOUD = jsonencode({
      cloud            = "aws"
      region           = data.aws_region.current.region
      launchTemplateId = aws_launch_template.created_host[0].id
    })
    SPYRIA_CREATED_HOSTS = tostring(local.created_hosts)
  } : {}
}

data "aws_caller_identity" "current" {}

data "aws_ssm_parameter" "created_host_ubuntu" {
  count = local.manages_created_hosts ? 1 : 0
  name  = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"
}

resource "aws_security_group" "created_host" {
  count       = local.manages_created_hosts ? 1 : 0
  name        = "${var.name}-created-host"
  description = "A created runtime host dials out to Spyria; nothing reaches it"
  vpc_id      = aws_vpc.main.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "created_host" {
  count = local.manages_created_hosts ? 1 : 0
  name  = "${var.name}-created-host"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "created_host_session_manager" {
  count      = local.manages_created_hosts ? 1 : 0
  role       = aws_iam_role.created_host[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "created_host" {
  count = local.manages_created_hosts ? 1 : 0
  name  = "${var.name}-created-host"
  role  = aws_iam_role.created_host[0].name
}

resource "aws_launch_template" "created_host" {
  count                  = local.manages_created_hosts ? 1 : 0
  name                   = "${var.name}-created-host"
  image_id               = data.aws_ssm_parameter.created_host_ubuntu[0].insecure_value
  update_default_version = true
  iam_instance_profile {
    arn = aws_iam_instance_profile.created_host[0].arn
  }
  network_interfaces {
    device_index                = 0
    subnet_id                   = aws_subnet.public[0].id
    security_groups             = [aws_security_group.created_host[0].id]
    associate_public_ip_address = true
    delete_on_termination       = true
  }
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  block_device_mappings {
    device_name = "/dev/sda1"
    ebs {
      volume_size           = 100
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }
  depends_on = [aws_route_table_association.public]
}

data "aws_iam_policy_document" "server_creates_hosts" {
  count = local.manages_created_hosts ? 1 : 0
  statement {
    sid       = "RunFromTheLaunchTemplate"
    actions   = ["ec2:RunInstances"]
    resources = ["${local.created_host_ec2_arn}:instance/*"]
    condition {
      test     = "ArnEquals"
      variable = "ec2:LaunchTemplate"
      values   = [aws_launch_template.created_host[0].arn]
    }
    condition {
      test     = "ArnEquals"
      variable = "ec2:InstanceProfile"
      values   = [aws_iam_instance_profile.created_host[0].arn]
    }
    condition {
      test     = "StringEquals"
      variable = "ec2:InstanceType"
      values   = local.created_host_instance_types
    }
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/spyria:created-host"
      values   = [var.name]
    }
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "aws:TagKeys"
      values   = local.created_host_tag_keys
    }
  }
  statement {
    sid       = "RunWithTaggedVolumes"
    actions   = ["ec2:RunInstances"]
    resources = ["${local.created_host_ec2_arn}:volume/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/spyria:created-host"
      values   = [var.name]
    }
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "aws:TagKeys"
      values   = local.created_host_tag_keys
    }
  }
  statement {
    sid     = "RunInTheSubnetWithTheSecurityGroup"
    actions = ["ec2:RunInstances"]
    resources = [
      aws_launch_template.created_host[0].arn,
      aws_subnet.public[0].arn,
      aws_security_group.created_host[0].arn,
      "arn:${data.aws_partition.current.partition}:ec2:${data.aws_region.current.region}::image/${data.aws_ssm_parameter.created_host_ubuntu[0].insecure_value}",
    ]
  }
  statement {
    sid       = "RunWithANetworkInterfaceInTheSubnet"
    actions   = ["ec2:RunInstances"]
    resources = ["${local.created_host_ec2_arn}:network-interface/*"]
    condition {
      test     = "ArnEquals"
      variable = "ec2:Subnet"
      values   = [aws_subnet.public[0].arn]
    }
  }
  statement {
    sid       = "TagOnlyAtLaunch"
    actions   = ["ec2:CreateTags"]
    resources = ["${local.created_host_ec2_arn}:instance/*", "${local.created_host_ec2_arn}:volume/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["RunInstances"]
    }
  }
  statement {
    sid       = "PassOnlyTheCreatedHostRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.created_host[0].arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }
  statement {
    sid       = "ManageOnlyCreatedHosts"
    actions   = ["ec2:StartInstances", "ec2:StopInstances", "ec2:TerminateInstances"]
    resources = ["${local.created_host_ec2_arn}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/spyria:created-host"
      values   = [var.name]
    }
  }
  statement {
    sid       = "ResizeOnlyCreatedHostsToTheirSizes"
    actions   = ["ec2:ModifyInstanceAttribute"]
    resources = ["${local.created_host_ec2_arn}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/spyria:created-host"
      values   = [var.name]
    }
    condition {
      test     = "StringEquals"
      variable = "ec2:Attribute/InstanceType"
      values   = local.created_host_instance_types
    }
  }
  statement {
    sid       = "ListInstances"
    actions   = ["ec2:DescribeInstances"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "server_creates_hosts" {
  count  = local.manages_created_hosts ? 1 : 0
  name   = "create-hosts"
  role   = aws_iam_role.server[0].id
  policy = data.aws_iam_policy_document.server_creates_hosts[0].json
}
