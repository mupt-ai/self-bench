# Mock-only tests: apply means apply to a mock provider, NEVER GCP.
mock_provider "google" {}
mock_provider "helm" {}
variables {
  project_id             = "selfbench-dev-testing"
  environment            = "dev"
  region                 = "us-central1"
  api_domains            = ["app.selfbench.example", "selfbench.example"]
  image                  = "us-central1-docker.pkg.dev/selfbench-dev-testing/selfbench/selfbench@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  activity_concurrency   = 8
  public_url             = "https://app.selfbench.example"
  results_site_url       = "https://selfbench.example"
  github_oauth_client_id = "oauth-client"
  temporal_address       = "us-central1.gcp.api.temporal.io:7233"
  temporal_namespace     = "selfbench-dev.abc12"
}
run "dev_foundation" {
  command = plan
  assert {
    condition = alltrue([for settings in [
      google_cloud_run_v2_service.api.template[0].containers[0].env,
      google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env,
      google_cloud_run_v2_service.gateway.template[0].containers[0].env,
    ] : one([for env in settings : env.value if env.name == "SELFBENCH_SUBSCRIPTIONS"]) == null])
    error_message = "Private subscriptions must be off by default."
  }
  assert {
    condition     = google_storage_bucket.artifacts.public_access_prevention == "enforced" && google_storage_bucket.artifacts.uniform_bucket_level_access
    error_message = "Artifacts must remain private."
  }
  assert {
    condition     = google_storage_bucket.artifacts.versioning[0].enabled && !google_storage_bucket.artifacts.force_destroy
    error_message = "Artifact versions must be retained and destructive bucket deletion disabled."
  }
  assert {
    condition     = length(google_storage_bucket.artifacts.lifecycle_rule) == 1 && alltrue([for rule in google_storage_bucket.artifacts.lifecycle_rule : alltrue([for condition in rule.condition : condition.days_since_noncurrent_time == 30 && condition.with_state == "ARCHIVED"])])
    error_message = "Only noncurrent artifact copies expire, 30 days after their delete."
  }
  assert {
    condition     = !google_sql_database_instance.app[0].settings[0].ip_configuration[0].ipv4_enabled && google_sql_database_instance.app[0].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY"
    error_message = "Cloud SQL must have no public address and require encrypted connections."
  }
  assert {
    condition     = google_artifact_registry_repository.app.docker_config[0].immutable_tags
    error_message = "Release tags must not be overwritten."
  }
  assert {
    condition     = length(google_secret_manager_secret.value) == 8 && output.deployment.task_queue == "selfbench-dev"
    error_message = "Each sensitive value has its own secret, and dev uses the matching queue."
  }
  assert {
    condition     = google_project_iam_custom_role.artifact_signer.permissions == toset(["iam.serviceAccounts.signBlob"])
    error_message = "GCS signing must not require a broad token creator/project admin grant."
  }
}
run "api_on_cloud_run" {
  command = plan
  variables {
    redirect_domains = { "www.selfbench.example" = "selfbench.example" }
  }
  assert {
    condition     = google_cloud_run_v2_service.api.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" && google_cloud_run_v2_service.api.invoker_iam_disabled
    error_message = "Only the load balancer reaches the API, and it may invoke it for anyone."
  }
  assert {
    condition     = google_cloud_run_v2_service.api.template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
    error_message = "The API reaches private Cloud SQL through the VPC."
  }
  assert {
    condition     = google_cloud_run_v2_service.api.template[0].containers[0].image == var.image && google_cloud_run_v2_service.api.template[0].containers[0].command == tolist(["bun", "dist/api/main.js"]) && length(google_cloud_run_v2_service.api.template[0].volumes) == 0
    error_message = "The API reads env values directly, with no env-file bundle mounts."
  }
  assert {
    condition = {
      for env in google_cloud_run_v2_service.api.template[0].containers[0].env : env.name => env.value_source[0].secret_key_ref[0].secret
      if length(env.value_source) > 0
      } == {
      GITHUB_OAUTH_CLIENT_SECRET    = "selfbench-github-oauth-client-secret"
      SELFBENCH_API_TOKEN           = "selfbench-api-token"
      SELFBENCH_DATABASE_URL        = "selfbench-database-url"
      SELFBENCH_EVAL_CREDENTIAL_KEY = "selfbench-eval-credential-key"
      SELFBENCH_SANDBOX_SECRET      = "selfbench-sandbox-secret"
      SELFBENCH_SESSION_SECRET      = "selfbench-session-secret"
      SELFBENCH_TEMPORAL_API_KEY    = "selfbench-temporal-api-key"
    }
    error_message = "The API reads only its required per-value secrets, never the worker token."
  }
  assert {
    condition     = alltrue([for env in google_cloud_run_v2_service.api.template[0].containers[0].env : env.value_source[0].secret_key_ref[0].version == "latest" if length(env.value_source) > 0])
    error_message = "Each deploy starts API instances on the latest secret versions."
  }
  assert {
    condition     = google_service_account.api.account_id == "selfbench-dev-api" && keys(google_secret_manager_secret_iam_member.api_reader) == ["api_token", "database_url", "eval_credential_key", "github_oauth_client_secret", "sandbox_secret", "session_secret"]
    error_message = "The API has its own identity and reads only API or shared secret values."
  }
  assert {
    condition     = length(google_certificate_manager_dns_authorization.api) == 3 && google_compute_url_map.api.path_matcher[0].default_url_redirect[0].host_redirect == "selfbench.example"
    error_message = "Every served or redirected host needs a certificate, and www redirects to the apex."
  }
}
run "results_site_cdn" {
  command = plan
  variables {
    redirect_domains    = { "www.selfbench.example" = "selfbench.example" }
    results_site_domain = "selfbench.example"
  }
  assert {
    condition     = length(google_compute_backend_service.results_site) == 1 && google_compute_backend_service.results_site[0].enable_cdn && google_compute_backend_service.results_site[0].compression_mode == "AUTOMATIC"
    error_message = "The results site's host goes through Cloud CDN, compressed."
  }
  assert {
    condition     = google_compute_backend_service.results_site[0].cdn_policy[0].cache_mode == "USE_ORIGIN_HEADERS" && !google_compute_backend_service.results_site[0].cdn_policy[0].negative_caching
    error_message = "The CDN keeps only what the API marks public, and never caches errors on its own."
  }
  assert {
    condition     = !google_compute_backend_service.results_site[0].cdn_policy[0].cache_key_policy[0].include_query_string && google_compute_backend_service.results_site[0].cdn_policy[0].serve_while_stale == 86400
    error_message = "Query strings never split the cache, and the last good copy is served through a day of errors."
  }
  assert {
    condition     = google_compute_backend_service.results_site[0].cdn_policy[0].request_coalescing
    error_message = "Concurrent requests for an expired copy share one request to the API."
  }
  assert {
    condition     = google_compute_backend_service.results_site[0].log_config[0].enable && google_compute_backend_service.results_site[0].log_config[0].sample_rate == 1
    error_message = "Every request to the results site is logged, cache hits included."
  }
  assert {
    condition     = one([for rule in google_compute_url_map.api.host_rule : rule.path_matcher if contains(tolist(rule.hosts), "selfbench.example")]) == "results-site" && google_compute_url_map.api.path_matcher[0].default_url_redirect[0].host_redirect == "selfbench.example"
    error_message = "Only the results site's host routes to the CDN backend; www still redirects."
  }
  assert {
    condition     = output.deployment.api.results_site_cdn.host == "selfbench.example"
    error_message = "The deploy needs the host and URL map to clear the CDN."
  }
  assert {
    condition     = one([for rule in google_compute_url_map.api.host_rule : tolist(rule.hosts) if rule.path_matcher == "app"]) == tolist(["app.selfbench.example"])
    error_message = "The results site's host never serves the model gateway."
  }
}
run "gateway_on_its_own_service" {
  command = plan
  override_resource {
    target          = google_compute_backend_service.api
    override_during = plan
    values          = { id = "api-backend" }
  }
  override_resource {
    target          = google_compute_backend_service.gateway
    override_during = plan
    values          = { id = "gateway-backend" }
  }
  assert {
    condition     = google_cloud_run_v2_service.gateway.ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" && google_cloud_run_v2_service.gateway.template[0].containers[0].command == tolist(["bun", "dist/gateway/main.js"]) && google_cloud_run_v2_service.gateway.template[0].containers[0].image == var.image
    error_message = "The gateway runs from the release image behind the load balancer only."
  }
  assert {
    condition     = google_cloud_run_v2_service.gateway.template[0].max_instance_request_concurrency == 16 && google_cloud_run_v2_service.gateway.template[0].scaling[0].max_instance_count == 20
    error_message = "Few streams share a gateway instance, so it scales out before its CPU saturates."
  }
  assert {
    condition = {
      for env in google_cloud_run_v2_service.gateway.template[0].containers[0].env : env.name => env.value_source[0].secret_key_ref[0].secret
      if length(env.value_source) > 0
      } == {
      SELFBENCH_DATABASE_URL        = "selfbench-database-url"
      SELFBENCH_EVAL_CREDENTIAL_KEY = "selfbench-eval-credential-key"
      SELFBENCH_SANDBOX_SECRET      = "selfbench-sandbox-secret"
    }
    error_message = "The gateway reads only the database, the vault key, and the trial key secret."
  }
  assert {
    condition = alltrue([
      for matcher in google_compute_url_map.api.path_matcher : matcher.default_service == "api-backend" && one(matcher.path_rule).service == "gateway-backend" && toset(one(matcher.path_rule).paths) == toset(["/gateway", "/gateway/*"])
      if matcher.name == "app"
    ]) && one([for rule in google_compute_url_map.api.host_rule : tolist(rule.hosts) if rule.path_matcher == "app"]) == tolist(["app.selfbench.example", "selfbench.example"])
    error_message = "The app's hosts send the gateway's path to the gateway service and everything else to the API."
  }
}
run "no_results_site_cdn_by_default" {
  command = plan
  assert {
    condition     = length(google_compute_backend_service.results_site) == 0 && output.deployment.api.results_site_cdn == null && !coalesce(google_compute_backend_service.api.enable_cdn, false)
    error_message = "Without a results site host there is no CDN, and the app's backend is never cached."
  }
}
run "results_site_must_be_served" {
  command = plan
  variables {
    results_site_domain = "elsewhere.example"
  }
  expect_failures = [var.results_site_domain]
}
run "worker_pool" {
  command = plan
  assert {
    condition     = google_cloud_run_v2_worker_pool.worker[0].scaling[0].manual_instance_count == 1 && google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].image == var.image
    error_message = "The worker runs the same release image as a fixed pool."
  }
  assert {
    condition     = google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].command == tolist(["node", "dist/temporal/worker-main.js"]) && length(google_cloud_run_v2_worker_pool.worker[0].template[0].volumes) == 0
    error_message = "The worker reads env values directly, with no env-file bundle mounts."
  }
  assert {
    condition     = one([for env in google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env : env.value if env.name == "SELFBENCH_ACTIVITY_CONCURRENCY"]) == "8"
    error_message = "The worker polls with the configured activity concurrency."
  }
  assert {
    condition = {
      for env in google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env : env.name => env.value_source[0].secret_key_ref[0].secret
      if length(env.value_source) > 0
      } == {
      SELFBENCH_API_TOKEN           = "selfbench-worker-api-token"
      SELFBENCH_DATABASE_URL        = "selfbench-database-url"
      SELFBENCH_EVAL_CREDENTIAL_KEY = "selfbench-eval-credential-key"
      SELFBENCH_SANDBOX_SECRET      = "selfbench-sandbox-secret"
      SELFBENCH_TEMPORAL_API_KEY    = "selfbench-temporal-api-key"
    }
    error_message = "The worker reads its own token and shared values, never API-only secrets."
  }
  assert {
    condition     = keys(google_secret_manager_secret_iam_member.runtime_reader) == ["database_url", "eval_credential_key", "sandbox_secret", "worker_api_token"]
    error_message = "The worker must not read API-only secret values."
  }
}
run "optional_secret_values" {
  command = plan
  variables {
    managed_offering = true
    stripe_price_id  = "price_test"
  }
  assert {
    condition = toset(keys(google_secret_manager_secret_iam_member.api_reader)) == toset([
      "api_token", "database_url", "eval_credential_key", "github_oauth_client_secret",
      "managed_e2b_api_key", "managed_modal_token_id", "managed_modal_token_secret",
      "managed_openrouter_api_key", "sandbox_secret", "session_secret",
      "stripe_secret_key", "stripe_webhook_secret",
    ])
    error_message = "Enabled optional values are readable by the API, including both Stripe secrets."
  }
  assert {
    condition     = !contains(keys(google_secret_manager_secret_iam_member.runtime_reader), "stripe_secret_key") && contains(keys(google_secret_manager_secret_iam_member.runtime_reader), "managed_modal_token_secret")
    error_message = "Workers get managed provider values but never Stripe."
  }
  assert {
    condition     = one([for env in google_cloud_run_v2_service.api.template[0].containers[0].env : env.value if env.name == "SELFBENCH_MANAGED_OFFERING"]) == "true"
    error_message = "The managed offering switch reaches the app."
  }
}
run "byok_only_ignores_billing_inputs" {
  command = plan
  variables {
    stripe_price_id = "price_test"
  }
  assert {
    condition     = length([for key in keys(google_secret_manager_secret_iam_member.api_reader) : key if startswith(key, "managed_") || startswith(key, "stripe_")]) == 0
    error_message = "Without the managed offering, no managed or Stripe secret is readable."
  }
  assert {
    condition     = length([for env in google_cloud_run_v2_service.api.template[0].containers[0].env : env.name if contains(["SELFBENCH_MANAGED_OFFERING", "SELFBENCH_STRIPE_PRICE_ID"], env.name)]) == 0
    error_message = "Without the managed offering, the app gets neither the switch nor a Stripe price."
  }
}
run "prod_foundation" {
  command = plan
  variables {
    embedded_subscriptions      = true
    project_id                  = "selfbench-prod-testing"
    environment                 = "prod"
    image                       = "us-central1-docker.pkg.dev/selfbench-prod-testing/selfbench/selfbench@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    cloud_sql_tier              = "db-custom-1-3840"
    cloud_sql_availability_type = "ZONAL"
  }
  assert {
    condition = alltrue([for settings in [
      google_cloud_run_v2_service.api.template[0].containers[0].env,
      google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env,
      google_cloud_run_v2_service.gateway.template[0].containers[0].env,
    ] : one([for env in settings : env.value if env.name == "SELFBENCH_SUBSCRIPTIONS"]) == "embedded"])
    error_message = "The API, worker and gateway must enable private subscriptions together."
  }
  assert {
    condition     = google_cloud_run_v2_service.api.deletion_protection && google_cloud_run_v2_worker_pool.worker[0].deletion_protection && google_sql_database_instance.app[0].deletion_protection && google_sql_database_instance.app[0].settings[0].deletion_protection_enabled
    error_message = "Production services and database must be deletion-protected."
  }
  assert {
    condition     = google_sql_database_instance.app[0].settings[0].tier == "db-custom-1-3840"
    error_message = "Production pilot SQL must use the reviewed lower-cost tier."
  }
  assert {
    condition     = google_sql_database_instance.app[0].settings[0].availability_type == "ZONAL"
    error_message = "Production pilot SQL must be zonal until HA is explicitly approved."
  }
  assert {
    condition     = google_sql_database_instance.app[0].settings[0].backup_configuration[0].point_in_time_recovery_enabled
    error_message = "Proposed prod SQL must enable point-in-time recovery."
  }
  assert {
    condition     = output.deployment.task_queue == "selfbench-prod" && google_storage_bucket.artifacts.name == "selfbench-prod-testing-artifacts"
    error_message = "Production queue/bucket must not reuse dev."
  }
}
run "external_database" {
  command = plan
  variables { create_cloud_sql = false }
  assert {
    condition     = length(google_sql_database_instance.app) == 0 && length(google_service_networking_connection.sql) == 0 && output.deployment.database == null
    error_message = "External DB mode must not create Cloud SQL or SQL peering."
  }
}
run "reject_unknown_environment" {
  command = plan
  variables { environment = "staging" }
  expect_failures = [var.environment]
}
run "reject_moving_image" {
  command = plan
  variables { image = "us-central1-docker.pkg.dev/selfbench-dev-testing/selfbench/selfbench:latest" }
  expect_failures = [var.image]
}
run "reject_no_api_domain" {
  command = plan
  variables { api_domains = [] }
  expect_failures = [var.api_domains]
}
run "allow_operator_chosen_project" {
  command = plan
  variables { project_id = "community-production" }
  assert {
    condition     = google_cloud_run_v2_service.api.project == "community-production"
    error_message = "The reusable module must accept an operator-chosen project ID."
  }
}
run "task_images_off_by_default" {
  command = plan
  assert {
    condition     = length([for env in google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env : env if startswith(env.name, "SELFBENCH_TASK_IMAGE_")]) == 0
    error_message = "Trials keep building Dockerfiles until task_images is set."
  }
  assert {
    condition     = length(google_artifact_registry_repository.tasks) == 0 && length(google_artifact_registry_repository_iam_member.runtime_task_images) == 0 && length(google_artifact_registry_repository_iam_member.api_task_images) == 0 && length(google_service_account.task_builder) == 0 && !contains(keys(google_project_service.api), "cloudbuild.googleapis.com")
    error_message = "Task image infrastructure must not be created until enabled."
  }
}
run "task_images" {
  command = plan
  variables {
    task_images = true
  }
  assert {
    condition = {
      for env in google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env : env.name => env.value
      if startswith(env.name, "SELFBENCH_TASK_IMAGE_REPOSITORY")
    } == { SELFBENCH_TASK_IMAGE_REPOSITORY = "us-central1-docker.pkg.dev/selfbench-dev-testing/selfbench-tasks" }
    error_message = "The worker builds into the task repository."
  }
  assert {
    condition     = one([for env in google_cloud_run_v2_service.api.template[0].containers[0].env : env.value if env.name == "SELFBENCH_TASK_IMAGE_REPOSITORY"]) == "us-central1-docker.pkg.dev/selfbench-dev-testing/selfbench-tasks"
    error_message = "The API serves pulls from the task repository."
  }
  assert {
    condition     = google_artifact_registry_repository.tasks[0].docker_config[0].immutable_tags
    error_message = "Task image tags must not be overwritten."
  }
  assert {
    condition     = google_artifact_registry_repository_iam_member.runtime_task_images[0].role == "roles/artifactregistry.repoAdmin" && google_artifact_registry_repository_iam_member.api_task_images[0].role == "roles/artifactregistry.reader"
    error_message = "Only the worker deletes task images; the API only reads them."
  }
  assert {
    condition = {
      for env in google_cloud_run_v2_worker_pool.worker[0].template[0].containers[0].env : env.name => env.value
      if contains(["SELFBENCH_TASK_IMAGE_BUILDER", "SELFBENCH_TASK_IMAGE_CACHE", "SELFBENCH_DOCKER_HUB_MIRROR", "SELFBENCH_CLOUD_BUILD_LOGS_BUCKET"], env.name)
      } == {
      SELFBENCH_TASK_IMAGE_BUILDER      = "cloud-build"
      SELFBENCH_TASK_IMAGE_CACHE        = "us-central1-docker.pkg.dev/selfbench-dev-testing/selfbench-task-cache"
      SELFBENCH_DOCKER_HUB_MIRROR       = "us-central1-docker.pkg.dev/selfbench-dev-testing/dockerhub"
      SELFBENCH_CLOUD_BUILD_LOGS_BUCKET = "selfbench-dev-testing-task-builds"
    }
    error_message = "The worker builds task images on Cloud Build, with a layer cache and the Docker Hub mirror."
  }
  assert {
    condition     = contains(keys(google_project_service.api), "cloudbuild.googleapis.com")
    error_message = "Task images need the Cloud Build API."
  }
  assert {
    condition = (
      google_artifact_registry_repository_iam_member.builder_task_images[0].role == "roles/artifactregistry.writer" &&
      google_artifact_registry_repository_iam_member.builder_task_cache[0].role == "roles/artifactregistry.writer" &&
      google_artifact_registry_repository_iam_member.builder_dockerhub[0].role == "roles/artifactregistry.reader" &&
      google_storage_bucket_iam_member.builder_logs[0].bucket == "selfbench-dev-testing-task-builds" &&
      # Cloud Build streams a log by rewriting its object, which Object Creator cannot do.
      google_storage_bucket_iam_member.builder_logs[0].role == "roles/storage.admin"
    )
    error_message = "Builds run untrusted setup code: their account may only push images, read the mirror and keep logs in their own bucket."
  }
  assert {
    condition     = google_service_account_iam_member.cloud_build_agent_builder[0].role == "roles/iam.serviceAccountTokenCreator" && endswith(google_service_account_iam_member.cloud_build_agent_builder[0].member, "@gcp-sa-cloudbuild.iam.gserviceaccount.com")
    error_message = "Cloud Build's service agent must mint the builder account's tokens, or builds as that account are denied."
  }
  assert {
    condition     = google_service_account_iam_member.runtime_acts_as_builder[0].role == "roles/iam.serviceAccountUser" && google_project_iam_member.runtime_cloud_build[0].role == "roles/cloudbuild.builds.editor"
    error_message = "The worker starts builds as the builder's account."
  }
  assert {
    condition     = google_artifact_registry_repository.dockerhub[0].mode == "REMOTE_REPOSITORY" && !google_artifact_registry_repository.task_cache[0].cleanup_policy_dry_run
    error_message = "Docker Hub is mirrored, and the build cache expires."
  }
}
run "gke_workers_off_by_default" {
  command = plan
  assert {
    condition     = length(google_container_cluster.workers) == 0 && length(helm_release.workers) == 0 && length(google_compute_subnetwork.app.secondary_ip_range) == 0
    error_message = "Harbor work stays on the Cloud Run pool until gke_workers is set."
  }
}
run "gke_workers" {
  command = plan
  variables {
    gke_workers = true

  }
  override_resource {
    target          = google_service_account.runtime
    override_during = plan
    values = {
      email = "selfbench-dev-runtime@selfbench-dev-testing.iam.gserviceaccount.com"
      name  = "projects/selfbench-dev-testing/serviceAccounts/selfbench-dev-runtime@selfbench-dev-testing.iam.gserviceaccount.com"
    }
  }
  assert {
    condition     = google_container_cluster.workers[0].enable_autopilot && toset([for range in google_compute_subnetwork.app.secondary_ip_range : range.range_name]) == toset(["gke-pods", "gke-services"])
    error_message = "Harbor workers run on Autopilot with pod and service ranges in the app subnet, next to Cloud SQL."
  }
  assert {
    condition     = length(google_service_account.gke_nodes) == 1 && google_artifact_registry_repository_iam_member.gke_nodes[0].role == "roles/artifactregistry.reader"
    error_message = "Nodes run as their own account, which can pull the release image."
  }
  assert {
    condition     = keys(google_secret_manager_secret_iam_member.worker_pod_reader) == ["database_url", "eval_credential_key", "sandbox_secret", "worker_api_token"]
    error_message = "Worker pods must not read API-only secret values."
  }
  assert {
    condition = yamldecode(helm_release.workers[0].values[0]).secrets == {
      files = [
        { resourceName = "projects/selfbench-dev-testing/secrets/selfbench-worker-api-token/versions/latest", path = "SELFBENCH_API_TOKEN" },
        { resourceName = "projects/selfbench-dev-testing/secrets/selfbench-database-url/versions/latest", path = "SELFBENCH_DATABASE_URL" },
        { resourceName = "projects/selfbench-dev-testing/secrets/selfbench-eval-credential-key/versions/latest", path = "SELFBENCH_EVAL_CREDENTIAL_KEY" },
        { resourceName = "projects/selfbench-dev-testing/secrets/selfbench-sandbox-secret/versions/latest", path = "SELFBENCH_SANDBOX_SECRET" },
        { resourceName = "projects/selfbench-dev-testing/secrets/selfbench-temporal-api-key/versions/latest", path = "SELFBENCH_TEMPORAL_API_KEY" },
      ]
      temporal = { id = "selfbench-temporal-api-key", version = "latest" }
    }
    error_message = "Worker pods and KEDA read the latest per-value secrets."
  }
  assert {
    condition     = yamldecode(helm_release.workers[0].values[0]).pools.combined.queue == "selfbench-dev-harbor" && yamldecode(helm_release.workers[0].values[0]).pools.combined.max == 20
    error_message = "KEDA scales on the Harbor queue, up to 20 pods by default."
  }
  assert {
    condition     = yamldecode(helm_release.workers[0].values[0]).pools.combined.replicas == 1 && yamldecode(helm_release.workers[0].values[0]).pools.combined.activities == 8 && yamldecode(helm_release.workers[0].values[0]).release == var.release_id
    error_message = "The cluster runs the workflow worker with the pool's instance count and activity slots, rolled on every release."
  }
  assert {
    condition     = length(google_cloud_run_v2_worker_pool.worker) == 0
    error_message = "With GKE workers, Cloud Run runs only the API."
  }
}
run "temporal_settings_required" {
  command = plan
  variables {
    temporal_address   = ""
    temporal_namespace = ""
  }
  expect_failures = [var.temporal_address, var.temporal_namespace]
}

run "split_workers" {
  command = plan
  variables {
    gke_workers        = true
    generation_workers = { workflow_replicas = 2, activity_concurrency = 5, harbor_max_replicas = 3, harbor_slots = 4 }
  }
  assert {
    condition     = local.worker_pools.combined.queue == "selfbench-dev-harbor" && local.worker_pools.evaluation.queue == "selfbench-dev-evaluation-harbor" && local.worker_pools.generation.queue == "selfbench-dev-generation-harbor"
    error_message = "The two dedicated Harbor queues must match API routing and leave the previous queue staffed."
  }
  assert {
    condition     = local.worker_pools.generation.slots == 4 && local.worker_pools.generation.max == 3 && local.worker_pools.generation.replicas == 2 && local.worker_pools.generation.activities == 5 && local.worker_pools.evaluation.max == 20
    error_message = "Generation capacity must not change evaluation capacity."
  }
}
run "retire_combined" {
  command = plan
  variables {
    gke_workers        = true
    generation_workers = { workflow_replicas = 1, activity_concurrency = 4, harbor_max_replicas = 2, drain_combined = false }
  }
  assert {
    condition     = toset(keys(local.worker_pools)) == toset(["evaluation", "generation"])
    error_message = "Only retire the old pool after explicitly disabling drain."
  }
}
