locals {
  database_ca_host_of_partition = {
    aws        = "truststore.pki.rds.amazonaws.com"
    aws-us-gov = "truststore.pki.us-gov-west-1.rds.amazonaws.com"
    aws-cn     = "rds-truststore.s3.cn-north-1.amazonaws.com.cn"
  }
}

data "http" "database_ca" {
  url = "https://${local.database_ca_host_of_partition[data.aws_partition.current.partition]}/${data.aws_region.current.region}/${data.aws_region.current.region}-bundle.pem"
  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && strcontains(self.response_body, "BEGIN CERTIFICATE")
      error_message = "The RDS CA bundle of the region could not be downloaded"
    }
  }
}

resource "aws_db_subnet_group" "postgres" {
  name       = var.name
  subnet_ids = aws_subnet.database[*].id
}

resource "aws_db_parameter_group" "postgres" {
  name   = "${var.name}-postgres18"
  family = "postgres18"
  parameter {
    name         = "rds.logical_replication"
    value        = "1"
    apply_method = "pending-reboot"
  }
  parameter {
    name         = "max_slot_wal_keep_size"
    value        = "10240"
    apply_method = "immediate"
  }
  parameter {
    name         = "ssl_min_protocol_version"
    value        = "TLSv1.3"
    apply_method = "immediate"
  }
}

resource "aws_db_instance" "postgres" {
  identifier                = var.name
  engine                    = "postgres"
  engine_version            = "18"
  instance_class            = local.size.database_class
  allocated_storage         = 20
  max_allocated_storage     = 200
  storage_encrypted         = true
  storage_type              = "gp3"
  ca_cert_identifier        = "rds-ca-ecc384-g1"
  copy_tags_to_snapshot     = true
  db_name                   = "spyria"
  username                  = "spyria"
  password                  = module.secrets.values.database_password
  db_subnet_group_name      = aws_db_subnet_group.postgres.name
  parameter_group_name      = aws_db_parameter_group.postgres.name
  vpc_security_group_ids    = [aws_security_group.database.id]
  backup_retention_period   = 7
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.name}-final"
  apply_immediately         = true
}
