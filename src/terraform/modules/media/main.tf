# ---------------------------------------------------------------------------
# Uploaded pictures (Architecture.md §3.4): one private bucket.
#
# NOTHING IN HERE IS PUBLIC, and nothing is served from it directly. A phone
# sends a picture through a form the API signs, and reads one through a link
# the API signs for five minutes, and the API signs that link only for a member
# of the calendar the picture belongs to. So there is no CloudFront in front of
# this bucket and no address anybody could guess or pass on: §3.4 drew a public
# /media/* path, and a calendar's cover turned out not to be public.
#
# The API function's permission to use the bucket is in modules/api, beside the
# rest of that function's role. This module is the bucket, the two settings
# that keep it shut, and the rule that clears uploads nobody claimed.
# ---------------------------------------------------------------------------

data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "media" {
  # Bucket names are global. The account id is what makes this one ours in
  # every environment without a random suffix nobody can remember.
  bucket = "${var.project}-${var.environment}-media-${data.aws_caller_identity.current.account_id}"

  # No force_destroy: a bucket with pictures in it refuses to be destroyed,
  # which is the right answer to a `terraform destroy` run in the wrong place.
}

# All four, so that neither a bucket policy nor an object ACL can open any of
# it, now or by a later mistake. Reads go through signed links, which these do
# not affect: a signed link is the API's own permission, lent for a while.
resource "aws_s3_bucket_public_access_block" "media" {
  bucket = aws_s3_bucket.media.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# An upload lands under incoming/ and is copied out when a calendar is pointed
# at it (modules/api, and pictures.ts in the API). Whatever is still there a
# day later was never set as anything: a form asked for and not used to the
# end, or a file that was refused. One rule, so abandoned uploads cost a day of
# storage and not for ever.
resource "aws_s3_bucket_lifecycle_configuration" "media" {
  bucket = aws_s3_bucket.media.id

  rule {
    id     = "expire-unclaimed-uploads"
    status = "Enabled"

    filter {
      prefix = "incoming/"
    }

    expiration {
      days = 1
    }
  }
}

data "aws_iam_policy_document" "tls_only" {
  statement {
    sid     = "TlsOnly"
    effect  = "Deny"
    actions = ["s3:*"]

    resources = [aws_s3_bucket.media.arn, "${aws_s3_bucket.media.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "media" {
  bucket = aws_s3_bucket.media.id
  policy = data.aws_iam_policy_document.tls_only.json

  # A bucket policy and the public access block written at the same moment can
  # collide, and the loser reports a conflict that a second apply clears.
  depends_on = [aws_s3_bucket_public_access_block.media]
}
