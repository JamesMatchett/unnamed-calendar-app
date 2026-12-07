# ---------------------------------------------------------------------------
# The HTTP API, one Lambda behind it, and the pool's JWT authoriser.
#
# See Architecture.md §3.3. HTTP API rather than REST API ($1.00 per million
# requests against $3.50, and lower latency), arm64 for roughly 20% off per
# GB-second, Node 22 with an esbuild bundle.
#
# Two routes, with different requirements on purpose:
#
#   GET /v1/health  no authoriser. If this fails, the fault is the API, the
#                   integration or the function, and identity is not involved.
#   GET /v1/me      the authoriser. A 401 here beside a 200 on health isolates
#                   the authoriser and nothing else.
#
# The authoriser is API Gateway's own JWT validation, not a Lambda authoriser:
# no cold start and no extra invocation on every request (§3.3).
#
# DEPLOYMENT: Terraform owns the bundle here, which reverses what §3.6 wrote.
# That section splits infrastructure from code so a deploy is not a state apply,
# on the reasoning that "infrastructure changes weekly; application code changes
# hourly". True later. Today there is one route, the infrastructure is what is
# moving, and the split would cost this slice its whole point: with
# ignore_changes on the code, `terraform apply` ships an empty function and
# proves nothing until a second pipeline runs. Revisit when deploys outpace
# infrastructure changes, or the first time a rollback needs to not be an apply.
# ---------------------------------------------------------------------------

locals {
  name = "${var.project}-${var.environment}-api"
}

# --- the artifact -----------------------------------------------------------

data "archive_file" "bundle" {
  type        = "zip"
  source_dir  = var.bundle_dir
  output_path = "${path.module}/.build/${var.environment}-bundle.zip"
}

# --- execution role ---------------------------------------------------------

data "aws_iam_policy_document" "assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  name               = "${local.name}-lambda"
  description        = "Execution role for the ${local.name} function"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

# The managed basic execution policy grants only CreateLogGroup, CreateLogStream
# and PutLogEvents. The log group itself is declared below rather than left to
# Lambda to create, because a group Lambda creates has no retention and keeps
# every line for ever.
resource "aws_iam_role_policy_attachment" "lambda_basic" {
  role       = aws_iam_role.lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

data "aws_iam_policy_document" "table_access" {
  statement {
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:BatchGetItem",
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:ConditionCheckItem",
    ]
    # The table and its indexes. Scan is absent: every access pattern in §4.4 is
    # a Query, and a Scan that reaches production is a design mistake that should
    # surface as an error rather than as a bill.
    resources = [var.table_arn, "${var.table_arn}/index/*"]
  }

  # An encrypted table refuses reads without this, with an error that names KMS
  # and not DynamoDB.
  statement {
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]
    resources = [var.table_kms_key_arn]
  }
}

resource "aws_iam_role_policy" "table_access" {
  name   = "table-access"
  role   = aws_iam_role.lambda.id
  policy = data.aws_iam_policy_document.table_access.json
}

# Pictures (§3.4). The function never carries a picture: it signs a form for a
# phone to send one through and a link for a member to read one by, and a
# signature is only as good as the signer's own permission, so these are the
# permissions those forms and links lend out.
data "aws_iam_policy_document" "media_access" {
  # Where an upload lands. PutObject is what the signed form lends to the
  # sender, and this prefix is the only one a form is ever signed for.
  statement {
    effect = "Allow"
    actions = [
      "s3:PutObject",
      # Read once, as the source of the copy that takes a picture in.
      "s3:GetObject",
      "s3:DeleteObject",
    ]
    resources = ["${var.media_bucket_arn}/incoming/*"]
  }

  # Where a picture is kept once taken in, and the only prefix a download link
  # is signed for. PutObject here is the function's own copy; no form is ever
  # signed for this prefix, which is what stops a sender replacing a picture
  # after it has been checked.
  statement {
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:GetObject",
      "s3:DeleteObject",
    ]
    resources = ["${var.media_bucket_arn}/cal/*"]
  }

  # Without this a read of a key that is not there answers 403, not 404, and
  # "nothing was uploaded" becomes indistinguishable from "this role is
  # broken": the first is an ordinary refusal and the second a server error.
  # No prefix condition. A read or a copy carries no prefix for a condition to
  # match, so one would switch the permission off for exactly the requests it
  # is here for.
  statement {
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [var.media_bucket_arn]
  }
}

resource "aws_iam_role_policy" "media_access" {
  name   = "media-access"
  role   = aws_iam_role.lambda.id
  policy = data.aws_iam_policy_document.media_access.json
}

# --- the function -----------------------------------------------------------

# Declared, not left to Lambda. Lambda creates a group on first invocation with
# retention set to Never Expire, and a group that already exists is left alone.
resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "api" {
  function_name = local.name
  role          = aws_iam_role.lambda.arn

  filename         = data.archive_file.bundle.output_path
  source_code_hash = data.archive_file.bundle.output_base64sha256

  # index.mjs, bundled ESM. The .mjs extension is what makes Node treat it as a
  # module regardless of any package.json, and there is no package.json in the
  # zip: the bundle carries its dependencies rather than resolving them.
  handler = "index.handler"
  runtime = "nodejs22.x"

  # arm64 is cheaper per GB-second for identical code (§3.3). Nothing here is
  # architecture-specific, since the bundle is JavaScript.
  architectures = ["arm64"]

  # 512 MB rather than the 128 MB default: CPU is allocated in proportion to
  # memory, so a larger setting is often both faster and cheaper for short
  # invocations. Worth measuring against real handlers before treating as final.
  memory_size = 512
  timeout     = 10

  environment {
    variables = {
      CALDER_ENVIRONMENT  = var.environment
      CALDER_COMMIT       = var.commit
      CALDER_TABLE        = var.table_name
      CALDER_MEDIA_BUCKET = var.media_bucket_name
      CALDER_USER_POOL_ID = var.user_pool_id
      CALDER_CLIENT_ID    = var.client_id
      CALDER_AUTH_DOMAIN  = var.auth_domain
      CALDER_PROVIDERS    = join(",", var.identity_providers)
      # Ask the SDK to reuse connections between invocations. Off by default in
      # older runtimes and free to set.
      AWS_NODEJS_CONNECTION_REUSE_ENABLED = "1"
    }
  }

  # Without this the function can run before its log group exists, and Lambda
  # then creates the group itself with no retention, leaving the declaration
  # above fighting a group it did not make.
  depends_on = [
    aws_cloudwatch_log_group.lambda,
    aws_iam_role_policy_attachment.lambda_basic,
  ]
}

# --- the API ----------------------------------------------------------------

resource "aws_apigatewayv2_api" "main" {
  name          = local.name
  protocol_type = "HTTP"
  description   = "Cal&der ${var.environment} API"
}

resource "aws_apigatewayv2_integration" "lambda" {
  api_id = aws_apigatewayv2_api.main.id

  integration_type = "AWS_PROXY"
  integration_uri  = aws_lambda_function.api.invoke_arn

  # Explicit, not defaulted. The handler reads `routeKey`, which format 1.0 does
  # not send, so a mismatch here makes every route answer 404 and look like a
  # routing mistake rather than a payload one.
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_authorizer" "jwt" {
  api_id = aws_apigatewayv2_api.main.id

  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = "${local.name}-jwt"

  jwt_configuration {
    # Every client id a token may carry. Rejecting an unexpected `aud` is the
    # difference between "a valid token from our pool" and "a valid token".
    audience = var.audiences
    issuer   = var.issuer
  }
}

resource "aws_apigatewayv2_route" "health" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/health"
  target    = "integrations/${aws_apigatewayv2_integration.lambda.id}"

  # No authorizer_id. Stated as an absence rather than left to the default so
  # that a reader can see the route is public on purpose.
  authorization_type = "NONE"
}

# Public, like health. A Cognito client id appears in every redirect URL the
# browser already sees, and PKCE is what makes knowing it useless.
resource "aws_apigatewayv2_route" "config" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/config"
  target    = "integrations/${aws_apigatewayv2_integration.lambda.id}"

  authorization_type = "NONE"
}

resource "aws_apigatewayv2_route" "me" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /v1/me"
  target    = "integrations/${aws_apigatewayv2_integration.lambda.id}"

  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

# Every calendar route, behind the pool's JWT authoriser.
#
# for_each rather than a block each, because the list only grows: members,
# events, RSVPs and suggestions are all coming, and eighteen near-identical
# resources is eighteen chances to paste the wrong authorizer_id into one of
# them. The three routes above stay written out because each is an exception
# that deserves its sentence.
#
# The route keys are the API Gateway spelling of the paths the mobile app has
# been queueing mutations against since before this API existed. They are a
# contract with callers already in the field, not a fresh choice.
resource "aws_apigatewayv2_route" "authenticated" {
  for_each = toset([
    "GET /v1/me/profile",
    "PUT /v1/me/profile",
    "GET /v1/calendars",
    "PUT /v1/calendars/{calendarId}",
    "GET /v1/calendars/{calendarId}",
    "PATCH /v1/calendars/{calendarId}",
    "DELETE /v1/calendars/{calendarId}",
    "POST /v1/calendars/{calendarId}/cover",
    "GET /v1/calendars/{calendarId}/cover",
    "GET /v1/calendars/{calendarId}/changes",
    "DELETE /v1/calendars/{calendarId}/members/{userId}",
    "PUT /v1/calendars/{calendarId}/members/{userId}",
    "DELETE /v1/calendars/{calendarId}/join-requests/{userId}",
    "PUT /v1/calendars/{calendarId}/invite",
    "POST /v1/calendars/{calendarId}/invite",
    "POST /v1/invites/preview",
    "POST /v1/invites/join",
    "PUT /v1/calendars/{calendarId}/invited/{handle}",
    "GET /v1/me/invites",
    "PUT /v1/me/invites/{calendarId}",
    "DELETE /v1/me/invites/{calendarId}",
    "PUT /v1/me/friend-requests/{handle}",
    "GET /v1/me/friends",
    "PUT /v1/me/friends/{userId}",
    "DELETE /v1/me/friends/{userId}",
    "PUT /v1/calendars/{calendarId}/events/{eventId}",
    "PATCH /v1/calendars/{calendarId}/events/{eventId}",
    "DELETE /v1/calendars/{calendarId}/events/{eventId}",
    "POST /v1/calendars/{calendarId}/events/{eventId}/photo",
    "GET /v1/calendars/{calendarId}/events/{eventId}/photo",
    "PUT /v1/calendars/{calendarId}/events/{eventId}/rsvp",
    "DELETE /v1/calendars/{calendarId}/events/{eventId}/rsvp",
    "PUT /v1/calendars/{calendarId}/events/{eventId}/rsvp/ticket",
  ])

  api_id    = aws_apigatewayv2_api.main.id
  route_key = each.value
  target    = "integrations/${aws_apigatewayv2_integration.lambda.id}"

  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.jwt.id
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.main.id
  name        = "$default"
  auto_deploy = true

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn

    # One JSON object per request. `authorizerError` is the field that says why
    # a 401 happened, and it is the reason these logs exist at all: without it
    # a rejected token and a missing one look identical from outside.
    format = jsonencode({
      requestId       = "$context.requestId"
      httpMethod      = "$context.httpMethod"
      path            = "$context.path"
      routeKey        = "$context.routeKey"
      status          = "$context.status"
      responseLength  = "$context.responseLength"
      integrationLat  = "$context.integrationLatency"
      responseLat     = "$context.responseLatency"
      authorizerError = "$context.authorizer.error"
      errorMessage    = "$context.error.message"
    })
  }

  default_route_settings {
    # A throttle is a cost control as much as an availability one: an
    # unthrottled public route plus a pay-per-request table is an open invitation
    # to spend money. Generous for a health check, low enough to notice.
    throttling_burst_limit = 100
    throttling_rate_limit  = 50
  }
}

resource "aws_cloudwatch_log_group" "access" {
  name              = "/aws/apigateway/${local.name}"
  retention_in_days = var.log_retention_days
}

# API Gateway invokes the function as a service principal, so the permission
# lives on the function rather than in the execution role.
resource "aws_lambda_permission" "api" {
  statement_id  = "AllowExecutionFromAPIGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"

  # Scoped to this API, so another API in the same account cannot invoke it.
  source_arn = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

# --- a name that outlives the API -------------------------------------------

# REGIONAL, and therefore in this region. An edge-optimised domain would need
# the certificate in us-east-1; HTTP APIs are regional only, so there is no
# choice to make here, just a trap to avoid.
resource "aws_acm_certificate" "api" {
  domain_name       = var.domain_name
  validation_method = "DNS"

  lifecycle {
    # ACM cannot swap a certificate on a domain in place. Without this, any
    # change that reissues it deletes the certificate the custom domain is
    # using before the replacement is validated, and the API is unreachable for
    # as long as validation takes.
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each = {
    for option in aws_acm_certificate.api.domain_validation_options :
    option.domain_name => {
      name   = option.resource_record_name
      record = option.resource_record_value
      type   = option.resource_record_type
    }
  }

  zone_id = var.zone_id
  name    = each.value.name
  type    = each.value.type
  records = [each.value.record]
  ttl     = 60

  # ACM rewrites the validation record's value when a certificate is reissued,
  # and the old one is not ours to keep.
  allow_overwrite = true
}

# Blocks until ACM has seen the record and issued. Without it the custom domain
# below is created against a PENDING_VALIDATION certificate and the apply fails
# with an error about the certificate rather than about DNS.
resource "aws_acm_certificate_validation" "api" {
  certificate_arn         = aws_acm_certificate.api.arn
  validation_record_fqdns = [for record in aws_route53_record.validation : record.fqdn]
}

resource "aws_apigatewayv2_domain_name" "api" {
  domain_name = var.domain_name

  domain_name_configuration {
    certificate_arn = aws_acm_certificate_validation.api.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

resource "aws_apigatewayv2_api_mapping" "api" {
  api_id      = aws_apigatewayv2_api.main.id
  domain_name = aws_apigatewayv2_domain_name.api.id
  stage       = aws_apigatewayv2_stage.default.id
}

# Alias rather than CNAME, so this works at a zone apex too. Production's zone
# IS api.calandder.com, so the record there is the apex and a CNAME would be
# illegal beside the zone's own SOA and NS records.
resource "aws_route53_record" "api" {
  zone_id = var.zone_id
  name    = var.domain_name
  type    = "A"

  alias {
    name                   = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
    zone_id                = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].hosted_zone_id
    evaluate_target_health = false
  }
}

# --- the change-log consumer (§5.1) -----------------------------------------
#
# The same bundle as the API, a different handler. One artifact means the
# consumer cannot drift from the handlers whose writes it is logging: they are
# built together, versioned together and deployed in the same apply.
#
# Its OWN role, though. The API queries GSI1 and reads items; this reads a
# stream and writes change items, and neither needs what the other has. Sharing
# a role would give the API the stream and the consumer the index for no reason
# beyond saving a resource.

data "aws_iam_policy_document" "changelog_access" {
  statement {
    effect = "Allow"
    actions = [
      # The counter, and the change items themselves. No Query and no index:
      # this function reads nothing back.
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
    ]
    resources = [var.table_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
    ]
    resources = [var.table_stream_arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]
    resources = [var.table_kms_key_arn]
  }

  statement {
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.changelog_failures.arn]
  }
}

resource "aws_iam_role" "changelog" {
  name               = "${local.name}-changelog"
  description        = "Execution role for the ${local.name} change-log consumer"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

resource "aws_iam_role_policy_attachment" "changelog_basic" {
  role       = aws_iam_role.changelog.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "changelog_access" {
  name   = "changelog-access"
  role   = aws_iam_role.changelog.id
  policy = data.aws_iam_policy_document.changelog_access.json
}

resource "aws_cloudwatch_log_group" "changelog" {
  name              = "/aws/lambda/${local.name}-changelog"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "changelog" {
  function_name = "${local.name}-changelog"
  role          = aws_iam_role.changelog.arn

  filename         = data.archive_file.bundle.output_path
  source_code_hash = data.archive_file.bundle.output_base64sha256

  handler       = "index.changeLog"
  runtime       = "nodejs22.x"
  architectures = ["arm64"]

  # Smaller than the API's, and longer. A batch is a loop of small writes rather
  # than one request somebody is waiting on, so throughput matters and latency
  # does not — but a full batch of a hundred records is a hundred sequential
  # round trips, which needs room.
  memory_size = 256
  timeout     = 60

  environment {
    variables = {
      CALDER_ENVIRONMENT                  = var.environment
      CALDER_COMMIT                       = var.commit
      CALDER_TABLE                        = var.table_name
      AWS_NODEJS_CONNECTION_REUSE_ENABLED = "1"
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.changelog,
    aws_iam_role_policy_attachment.changelog_basic,
  ]
}

# Where a batch goes when it will not go anywhere else.
#
# Not optional. Without a failure destination the choice is between retrying a
# poison record until the shard's data expires — which stops the change log for
# that calendar and every other one on the shard — and dropping it silently,
# which corrupts sync in a way nobody notices until a client is missing an
# event it never knew about. This makes the failure loud and keeps the pointer
# to it.
resource "aws_sqs_queue" "changelog_failures" {
  name = "${local.name}-changelog-failures"
  # Fourteen days, the maximum, because the thing this holds is a signal that
  # something is wrong and a weekend should not be enough to lose it.
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_lambda_event_source_mapping" "changelog" {
  event_source_arn  = var.table_stream_arn
  function_name     = aws_lambda_function.changelog.arn
  starting_position = "LATEST"

  # LATEST, not TRIM_HORIZON. TRIM_HORIZON would replay every write already in
  # the stream on first deploy and assign sequence numbers to history, which is
  # not what the log is for: the change log starts when it starts, and items
  # that pre-date it are picked up by a client's first full read rather than as
  # a flood of retrospective changes.

  batch_size = 100
  # One second, so a change is visible to a syncing client about a second after
  # it is written rather than whenever a batch of a hundred happens to fill.
  maximum_batching_window_in_seconds = 1

  # One at a time per shard. The whole ordering guarantee rests on records for a
  # partition key arriving in order, and parallelising the shard throws it away.
  parallelization_factor = 1

  # Partial batch failure: a retry resumes at the first record that failed
  # rather than replaying the ones already logged. The handler returns the
  # identifiers; this is what makes API Gateway act on them.
  function_response_types = ["ReportBatchItemFailures"]

  # A batch that fails for one bad record is split rather than retried whole,
  # so one poison record cannot hold ninety-nine good ones hostage.
  bisect_batch_on_function_error = true

  # Finite, with somewhere for the remains to go. The default is -1, which means
  # retry until the record ages out of the stream — twenty-four hours during
  # which that shard's change log does not advance at all.
  maximum_retry_attempts = 10

  destination_config {
    on_failure {
      destination_arn = aws_sqs_queue.changelog_failures.arn
    }
  }
}
