variable "project_id" {
  type = string
}
variable "region" {
  type    = string
  default = "us-central1"
}
variable "create_cloud_sql" {
  type    = bool
  default = true
}
variable "cloud_sql_tier" {
  type    = string
  default = "db-custom-1-3840"
}
variable "cloud_sql_availability_type" {
  type    = string
  default = "ZONAL"
}
variable "cloud_sql_retained_backups" {
  type    = number
  default = 7
}
variable "api_domains" {
  type = list(string)
}
variable "results_site_domain" {
  type    = string
  default = null
}
variable "redirect_domains" {
  type    = map(string)
  default = {}
}
variable "image" {
  description = "Set by the deploy workflow to the digest it just pushed."
  type        = string
}
variable "release_id" {
  description = "Set by the deploy workflow from the GitHub run."
  type        = string
  default     = "manual"
}
variable "public_url" {
  type = string
}
variable "results_site_url" {
  type = string
}
variable "release_github_ids" {
  description = "GitHub account ids whose workspaces may release groups."
  type        = list(number)
  default     = []
}
variable "github_oauth_client_id" {
  type = string
}
variable "stripe_price_id" {
  type    = string
  default = null
}
variable "dari_link_client_id" {
  type    = string
  default = null
}
variable "managed_offering" {
  type    = bool
  default = false
}
variable "sentry_dsn" {
  type    = string
  default = null
}
variable "sentry_browser_dsn" {
  type    = string
  default = null
}
variable "posthog_api_key" {
  type    = string
  default = null
}
variable "activity_concurrency" {
  type = number
}
variable "worker_instances" {
  type    = number
  default = 1
}
variable "gke_workers" {
  description = "Run the Temporal workers on GKE Autopilot, Harbor work scaled by KEDA."
  type        = bool
  default     = false
}
variable "temporal_address" {
  type = string
}
variable "temporal_namespace" {
  type = string
}
variable "harbor_worker_max_replicas" {
  type    = number
  default = 20
}
variable "task_images" {
  type    = bool
  default = false
}

variable "generation_workers" {
  description = "Give generation its own GKE workers and move evaluation to a dedicated queue. Keep the old combined queues staffed until all previous workflows have finished."
  type = object({
    workflow_replicas    = number
    activity_concurrency = number
    harbor_max_replicas  = number
    harbor_slots         = optional(number, 10)
    drain_combined       = optional(bool, true)
  })
  default = null
}
