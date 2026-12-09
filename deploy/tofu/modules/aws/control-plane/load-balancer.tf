resource "aws_lb" "main" {
  name               = var.name
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.load_balancer.id]
  idle_timeout       = 3600

  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "server" {
  name                 = "${var.name}-server"
  port                 = 3000
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30
  health_check {
    path    = "/health/live"
    matcher = "200"
  }
}

resource "aws_acm_certificate" "main" {
  domain_name       = var.hostname
  validation_method = "DNS"
  key_algorithm     = "EC_secp384r1"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "main" {
  count           = var.binds_hostname ? 1 : 0
  certificate_arn = aws_acm_certificate.main.arn
}

resource "aws_lb_listener" "https" {
  count             = var.binds_hostname ? 1 : 0
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07"
  certificate_arn   = aws_acm_certificate_validation.main[0].certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.server.arn
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# ECS refuses a service whose target group no listener uses, and the HTTPS listener waits for the issued certificate.
resource "aws_lb_listener_rule" "health_until_bound" {
  count        = var.binds_hostname ? 0 : 1
  listener_arn = aws_lb_listener.http.arn
  priority     = 1
  condition {
    path_pattern {
      values = ["/health/live"]
    }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.server.arn
  }
}
