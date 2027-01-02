output "finops_dataset_id" {
  description = "Dataset ID of the metadata-only FinOps BigQuery dataset."
  value       = google_bigquery_dataset.ag_finops.dataset_id
}

output "soc_audit_dataset_id" {
  description = "Dataset ID of the CMEK-encrypted SOC prompt audit BigQuery dataset."
  value       = google_bigquery_dataset.ag_audit_prompts.dataset_id
}

output "finops_table_fqn" {
  description = "Fully-qualified BigQuery table name for FinOps metadata streaming inserts."
  value       = "${var.project_id}.${google_bigquery_table.inference_usage_events.dataset_id}.${google_bigquery_table.inference_usage_events.table_id}"
}

output "tool_usage_table_fqn" {
  description = "Fully-qualified BigQuery table name for metadata-only Antigravity tool & agent usage events."
  value       = "${var.project_id}.${google_bigquery_table.tool_usage_events.dataset_id}.${google_bigquery_table.tool_usage_events.table_id}"
}

output "tool_usage_unified_view_fqn" {
  description = "Fully-qualified BigQuery view name coalescing Layer 1 gateway_wire and Layer 2 client_otlp tool events."
  value       = "${var.project_id}.${google_bigquery_table.v_tool_usage_unified.dataset_id}.${google_bigquery_table.v_tool_usage_unified.table_id}"
}

output "soc_audit_table_fqn" {
  description = "Fully-qualified BigQuery table name for Model Armor SDP-redacted SOC prompt audit inserts."
  value       = "${var.project_id}.${google_bigquery_table.prompt_audit_events.dataset_id}.${google_bigquery_table.prompt_audit_events.table_id}"
}

output "budget_alerts_topic_id" {
  description = "Pub/Sub topic ID receiving 70%/85%/90%/100% hierarchical budget threshold alerts (exported after topic publisher IAM completes)."
  value       = google_pubsub_topic.budget_alerts.id
  depends_on = [
    google_pubsub_topic_iam_member.gateway_budget_alerts_publisher,
  ]
}

output "budget_alerts_dlq_topic_id" {
  description = "Dead-letter Pub/Sub topic ID for undeliverable budget alert notifications."
  value       = google_pubsub_topic.budget_alerts_dlq.id
}

output "budget_alerts_subscription_id" {
  description = "Subscription ID that delivers budget alerts to the Gateway."
  value       = google_pubsub_subscription.budget_alerts_sub.id
}

output "budget_alerts_dlq_subscription_name" {
  description = "Subscription holding budget alerts that could not be delivered (read it with gcloud pubsub subscriptions pull)."
  value       = google_pubsub_subscription.budget_alerts_dlq_sub.name
}

output "monitoring_dashboard_id" {
  description = "Cloud Monitoring SRE overview dashboard ID (empty when enable_monitoring_alerts is false)."
  value       = try(google_monitoring_dashboard.platform_overview[0].id, "")
}

output "gateway_availability_slo_name" {
  description = "Resource name of the Gateway availability SLO (empty when alerts or SLOs are disabled)."
  value       = try(google_monitoring_slo.gateway_availability[0].name, "")
}
