# SelfBench Infrastructure

SelfBench runs on a small GCP stack managed with Terraform:

- one isolated project per environment
- the API on Cloud Run behind a global HTTPS load balancer
- the Temporal workers on GKE Autopilot (`gke_workers`), or else as a Cloud Run worker pool
- a private Cloud SQL PostgreSQL instance
- private GCS artifact storage
- Artifact Registry and Secret Manager
- GitHub Actions authentication through Workload Identity Federation

Terraform owns everything, including each release: the image digest, public origins and non-secret runtime settings are Terraform inputs. GitHub Actions builds the image and applies the plan.

## Layout

```text
infra/
├── terraform/
│   ├── environments/{dev,prod}/
│   └── modules/selfbench-environment/
├── runtime/
│   └── *.env.example
├── ci/{verify-source,new-migrations}.sh
└── check.sh
```

## Prerequisites

- Terraform 1.14.2
- Google Cloud CLI
- `jq`
- a GCP project with billing enabled
- a private, versioned GCS bucket for Terraform state

Project creation, billing attachment, GitHub environment protection, and the initial Workload Identity Federation setup are organization-level bootstrap operations. Configure them once through your normal cloud administration process; they are intentionally not implemented as a second provisioning framework in this repository.

## Validate Locally

Validation does not use cloud credentials:

```sh
bash infra/check.sh
```

This checks shell syntax and each environment's settings, formats and validates Terraform, and runs the module's native Terraform tests.

## Plan and Apply Manually

The environment's settings come from its committed `terraform.tfvars.json`. Copy the backend example without committing the result:

```sh
cd infra/terraform/environments/dev
cp backend.hcl.example backend.hcl
```

Put `image`, `release_id`, `public_url`, `results_site_url`, `results_site_domain` and `activity_concurrency`, which the deploy workflow supplies, in an uncommitted `deploy.tfvars.json`, then initialize, review a saved plan, and apply that exact plan:

```sh
terraform init -backend-config=backend.hcl -input=false
terraform validate
terraform plan -var-file=deploy.tfvars.json -out=dev.tfplan
terraform show -no-color dev.tfplan
terraform apply dev.tfplan
```

Use the independent `prod` root, project, state bucket, and variables for production. Terraform state and saved plans may contain sensitive infrastructure data; do not publish them as public CI artifacts.

## Runtime Configuration

Terraform creates one Secret Manager container for each sensitive runtime value. Values are loaded out of band so they never enter Terraform state:

```sh
printf '%s' "$VALUE" | gcloud secrets versions add selfbench-session-secret --project PROJECT --data-file=-
```

Required secrets:

- `selfbench-database-url`
- `selfbench-eval-credential-key`
- `selfbench-sandbox-secret`
- `selfbench-temporal-api-key`
- `selfbench-github-oauth-client-secret`
- `selfbench-session-secret`
- `selfbench-api-token`
- `selfbench-worker-api-token`

The managed offering's secrets are not Terraform's. Create each one, with its version, before turning on its feature; Terraform only grants the API and workers access:

- `selfbench-managed-openrouter-api-key`, `selfbench-managed-e2b-api-key`, `selfbench-managed-modal-token-id` and `selfbench-managed-modal-token-secret` when `managed_offering` is true
- `selfbench-stripe-secret-key` and `selfbench-stripe-webhook-secret` when `managed_offering` is true and `stripe_price_id` is set
- `selfbench-dari-link-client-secret` when `dari_link_client_id` is set: the client secret of that Dari Link app

```sh
gcloud secrets create selfbench-managed-e2b-api-key --project PROJECT --replication-policy=user-managed --locations=REGION
```

Turning the feature off removes that access and leaves the secrets in place; delete them by hand once no revision you might roll back to reads them.

`selfbench-task-canary` is retired: nothing reads it, and Terraform keeps its container only because secrets are never destroyed.

`managed_offering` is the one switch for the managed offering (`SELFBENCH_MANAGED_OFFERING` in the app). It defaults to false: the deployment is bring-your-own-key only, reads none of the secrets above, ignores `stripe_price_id`, and the app has no Billing page.

Cloud Run and GKE read `latest` when new instances start. Add a secret version, then deploy; the deploy labels new Cloud Run revisions with its run ID, so every release starts instances with the latest values. Running instances keep the values they started with until they are replaced.

Each environment's non-secret settings live in `infra/terraform/environments/<env>/terraform.tfvars.json`, which Terraform loads on its own; the rest are derived by Terraform. `infra/check.sh` fails on a key that names no variable. See `infra/runtime/*.env.example` for the full split. Images are deployed by immutable Artifact Registry digest.

The runtime expects:

- a TLS PostgreSQL URL
- separate Temporal namespaces for dev and prod
- separate GitHub OAuth applications
- a configured public HTTPS origin, listed with the results site's host in `api_domains`

## GitHub Deployment

The repository includes:

- `.github/workflows/deploy-dev.yml` for `main`
- `.github/workflows/deploy-prod.yml` for stable GitHub releases
- `.github/workflows/deploy-reusable.yml` for the shared build, plan, and apply steps

Configure `dev` and `prod` GitHub environments. Production should require reviewers and allow only release tags. Each environment needs these variables:

| Variable | Purpose |
| --- | --- |
| `GCP_DEPLOY_ENABLED` | Set to `true` to enable deployment |
| `GCP_PROJECT_ID` | Target GCP project |
| `GCP_PLAN_WORKLOAD_IDENTITY_PROVIDER` | Planner WIF provider |
| `GCP_PLAN_SERVICE_ACCOUNT` | Planner service account |
| `GCP_APPLY_WORKLOAD_IDENTITY_PROVIDER` | Apply/deploy WIF provider |
| `GCP_APPLY_SERVICE_ACCOUNT` | Apply/deploy service account |
| `TF_STATE_BUCKET` | Environment Terraform state bucket |
| `SELFBENCH_PUBLIC_URL` | Public HTTPS origin |
| `SELFBENCH_RESULTS_SITE_URL` | Results site HTTPS origin, checked after each deploy. Its host becomes `results_site_domain`: that host is served through Cloud CDN, and its cache is cleared after each apply |
| `SELFBENCH_ACTIVITY_CONCURRENCY` | Worker concurrency from 1 to 100 |

The workflow:

1. validates the repository and application;
2. verifies the source event before cloud authentication;
3. builds and pushes a digest-pinned image (on dev, alongside step 1 rather than after it);
4. creates a saved Terraform plan with the planner identity, with that digest, the public origins, run ID and activity concurrency as inputs;
5. creates a Cloud SQL backup: before every prod release, and before a dev release only when it brings migrations the dev database has not run (`infra/ci/new-migrations.sh`), since Cloud SQL's daily backups and point-in-time recovery cover the rest;
6. applies that same local plan with the apply identity. The new API revision migrates the database as it starts, then the worker pool rolls;
7. checks the public API and results site.

GitHub environment protection is the approval boundary. Terraform provides state locking. Dev accepts the default branch (push or manual dispatch); prod accepts only a published, non-draft, non-prerelease release whose commit is on the default branch. `infra/ci/verify-source.sh` checks this before cloud authentication. The planner and apply identities are separate service accounts reached through OIDC/WIF, never service-account keys. The saved plan stays on the ephemeral runner and is applied by path; a retried job plans again.

### Production Releases

Publish one stable GitHub release to deploy the app and ship `sbench` from the same commit. Deploy Prod queues stable releases, builds and smoke-tests the CLI, and reserves its tag before rollout. The tag alone does not make the CLI available. After the production HTTPS checks pass, it publishes the binary and checksum as a `cli-v0.4.<run number>` prerelease for existing installers and `sbench update`. No separate tag push or package version edit is needed. The npm package is independent.

If only CLI publication fails, rerun the failed job to reuse the built artifact. To roll back after a newer release, publish a new stable release targeting the desired commit rather than retrying an older workflow.

## Cloud Run

The API is a Cloud Run service reachable only through the load balancer, with its own service account. It can scale out: nothing about a request or a Codex sign-in lives in process memory. It reads the client IP from the address the load balancer appends to `X-Forwarded-For`. Without `gke_workers`, the worker is a worker pool of `worker_instances` instances under the runtime service account, polling both queues. Both reach private Cloud SQL through the VPC.

The model gateway that trials' agents call is its own Cloud Run service from the same image (`bun dist/gateway/main.js`, `gateway.tf`), under the API's service account but with the database URL, vault key, sandbox secret, managed OpenRouter key and, when enabled, Dari Link settings for judges. The load balancer sends `/gateway` and `/gateway/*` on the app's hosts (every API domain except the results site) to it, so sandboxes keep the address they already reach. It takes `gateway_request_concurrency` (16) calls per instance, up to `gateway_max_instances` (20), so a batch's long, large model calls scale it out instead of saturating the API's CPU. The API still serves the same route for a local stack.

Before the first release to a new environment:

1. Grant the plan and apply roles the permissions for Cloud Run services and worker pools (`run.services.*`, `run.workerPools.*`, `run.operations.get`, and `iam.serviceAccounts.actAs` on the API and runtime accounts), the global load balancer (`compute.globalAddresses`, `compute.regionNetworkEndpointGroups`, `compute.backendServices`, `compute.urlMaps` including `compute.urlMaps.invalidateCache` for the apply role, which clears the results site's CDN after each release, `compute.targetHttpProxies`, `compute.targetHttpsProxies`, `compute.globalForwardingRules`, and their operations), Certificate Manager (`certificatemanager.dnsauthorizations`, `certs`, `certmaps`, `certmapentries`, and `operations`), `artifactregistry.repositories.downloadArtifacts` (Cloud Run checks that the deploying account can read the image), and service account creation. The plan role only needs the `get` and `list` permissions. A Terraform plan names any permission that is still missing.
2. Put `"api_domains": ["app.example", "example"]` and, if needed, `"redirect_domains": {"www.example": "example"}` in the environment's `terraform.tfvars.json`, and release.
3. Add each CNAME under `deployment.api.dns_authorizations`, and point each domain's A record at `deployment.api.address`. The certificate becomes active a few minutes after the CNAMEs resolve (`gcloud certificate-manager certificates describe selfbench-<env>-api`), and the load balancer answers HTTPS a few minutes after that.

## GKE Workers

With `"gke_workers": true`, every Temporal worker runs on a GKE Autopilot cluster in the app VPC, from `modules/selfbench-environment/charts/selfbench-workers`, and Cloud Run runs only the API. The workflow worker is a Deployment of `worker_instances` pods; a restart loses no work, since workflows replay and sandbox activities complete through the callback API. Harbor work (the `<task queue>-harbor` queue: Harbor checks and solver trials) runs as jobs: KEDA starts a job pod per 100 waiting tasks, up to `harbor_worker_max_replicas` at once; each runs up to 100 and exits after 5 idle minutes (or stops taking work after a day, or once a newer release answers `/healthz`), so no busy pod is ever removed. Autopilot caps termination grace at 10 minutes, which is why these are jobs rather than a Deployment. Worker pods keep to nodes of their own (Autopilot workload separation), where GKE's system Deployments cannot preempt them; billing stays per pod request. Harbor nodes run as their own `selfbench-<env>-gke-nodes` account (image pulls, logs, metrics); the apply role also needs `iam.serviceAccounts.actAs` on it.

To turn it on:

1. Grant the apply role `roles/container.admin`, and the plan role `container.clusters.get` plus read access to Secrets in the `keda` and `selfbench` namespaces, where Helm keeps its release records. Both also need `compute.instanceGroupManagers.get` and `.list`: the provider reads the cluster's node pools through them.
2. Add the Temporal API key as a version of `selfbench-temporal-api-key`.
3. Add `"gke_workers": true`, `"temporal_address"` and `"temporal_namespace"` to the environment's `terraform.tfvars.json`, and release.

### Separate Evaluation and Generation Workers

By default one pool serves both workloads. On GKE, set `generation_workers` in the environment's Terraform inputs to give each workload its own workflow Deployment and KEDA Harbor ScaledJob. For example:

```json
{
  "generation_workers": {
    "workflow_replicas": 1,
    "activity_concurrency": 4,
    "harbor_max_replicas": 3,
    "harbor_slots": 5,
    "drain_combined": true
  }
}
```

Evaluation keeps the original sizing. In this example generation adds one always-on pod and up to three Harbor pods with five slots each. These are worker budgets, not separate provider quotas: credentials, storage, the database and sandbox provider limits are still shared. Monitor backlog and failures separately by Temporal queue and Kubernetes `app` label.

New work goes to `<base>-evaluation` or `<base>-generation`, with `-harbor` appended for Harbor activities. Keep `drain_combined` true (the default) during migration. This also keeps the old pool and its capacity: existing workflows, including sleeping and paused ones, stay on their original queues. Only set it false after there are no open legacy workflows or outstanding activities. To roll back after new work has started, pause submissions and drain the new queues before removing `generation_workers`. Never remove pollers based solely on an empty backlog.

For manual deployments, set `SELFBENCH_EVAL_TASK_QUEUE` and `SELFBENCH_GENERATION_TASK_QUEUE` identically across API and workers, with distinct queue names. Select `SELFBENCH_WORKER_WORKLOAD=evaluation` or `generation` per worker, and `SELFBENCH_WORKER_ROLE=all`, `workflows` or `harbor` within each workload. The default `combined` worker polls `SELFBENCH_TASK_QUEUE` and its Harbor sibling. Local Compose needs no changes.

## Task Images

With `"task_images": true`, every check builds the task's agent and verifier images on Google Cloud Build into the `selfbench-tasks` Artifact Registry repository before its gates, and the gates and every later trial start from them by digest. Builds run as their own service account (`<env>-task-builder`), which may only push to `selfbench-tasks` and `selfbench-task-cache` (BuildKit's layer cache, expired after two weeks), read the `dockerhub` remote repository (Docker Hub through Artifact Registry), and add objects to the `<project>-task-builds` logs bucket. The runtime account starts builds as that account, reads their logs, and deletes images a candidate did not keep or a person rejected; the API account only reads the repository. Sandbox providers never get a credential for the repository: they pull through the API's `/v2/` registry endpoint with a grant for one task's images, and image layers are redirected to Artifact Registry's own download URLs.

To turn it on:

1. Grant the apply role `artifactregistry.repositories.create` (already needed for `selfbench`), `artifactregistry.repositories.setIamPolicy`, `iam.serviceAccounts.create`, `storage.buckets.create` and `resourcemanager.projects.setIamPolicy` (for the runtime account's `roles/cloudbuild.builds.editor`).
2. Add `"task_images": true` to the environment's `terraform.tfvars.json`, and release.

## Operational Notes

- Dev and prod must not share projects, buckets, databases, Temporal namespaces, OAuth apps, or secrets.
- The API and the worker run under separate service accounts and read only the secret values they need.
- Roll back an image only when database migrations and Temporal workflow replay remain compatible.
- Keep previous image digests and secret versions. Disable old secret versions only after the instances using them have been replaced. Never auto-roll back a database migration.

### Hosted signup notifications via PostHog

The API captures `user signed in` after successful GitHub OAuth when analytics is
configured. `is_signup` is a boolean: true only for the transaction that created
the user, false for returning users. Invitations alone emit nothing. The distinct
ID is `github:<id>`; the server sets `login` and the browser can also set `name`.
Neither supplies `email`. This is best-effort analytics, not a delivery guarantee.

**Leave the destination disabled** unless an approved source already provides a
verified `person.properties.email` at event time and the project enforces consent
and opt-outs for this use. Confirm that only trusted events and profiles can
trigger the destination: the public project key alone does not authenticate senders.
Do not infer an email from a login, bypass exclusions, or replay old events.

1. In the production PostHog project's Data pipelines → Destinations, create a
   Slack destination with the approved workspace. Set **Channel to post to** to
   `C09TL2XDDDY`. Check membership and grant the PostHog app access.
2. Trigger on `user signed in` with **all** event filters: `environment` equals
   `prod`, `via` equals `session`, `is_signup` equals boolean `true`. Require the
   person property `email` to match `^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}$`
   to skip absent values and Slack markup. Apply the project's consent exclusions.
3. Clear default **Blocks** (`[]`) and attachments. Set **Plain text message** to
   `BANG! {person.properties.email} signed up on Self-Bench`. Leave thread and
   update timestamps empty. Preview with synthetic data only; verify a login and
   a signup without email are excluded before considering activation.
