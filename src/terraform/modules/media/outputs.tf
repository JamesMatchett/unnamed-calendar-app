output "bucket_name" {
  description = "Name of the private bucket uploaded pictures are kept in."
  value       = aws_s3_bucket.media.bucket
}

output "bucket_arn" {
  description = "ARN of the pictures bucket, for the API function's policy."
  value       = aws_s3_bucket.media.arn
}
