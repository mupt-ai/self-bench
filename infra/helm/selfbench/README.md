# SelfBench Portable Helm Chart

Deploy SelfBench on any standard Kubernetes cluster (AWS EKS, on-prem K8s, k3s, kind, GKE Standard) with plain PostgreSQL, S3-compatible object storage, and self-hosted OSS Temporal — no Temporal Cloud or GCP-specific services required.

## Components

- **API (`api`)**: Serves the web UI, REST API, sandbox callbacks, and (when `gateway.enabled: false`) the embedded model gateway on `/gateway`.
- **Gateway (`gateway`, optional)**: Split model gateway (`bun dist/gateway/main.js`) so streaming LLM traffic scales independently of the API. When `ingress.enabled: true` and `gateway.enabled: true`, `/gateway` routes to this service automatically.
- **Workflow Worker (`workflowWorker`)**: Runs Temporal workflows and lightweight/hand-off activities (`SELFBENCH_WORKER_ROLE=workflows`).
- **Harbor Worker (`harborWorker`)**: Runs Harbor verification and solver trials (`SELFBENCH_WORKER_ROLE=harbor`). Defaults to a standard Kubernetes `Deployment` (`mode: deployment`); set `mode: keda` for queue-driven KEDA `ScaledJob` autoscaling using a standard Kubernetes Secret or unauthenticated OSS Temporal.
- **Bundled OSS Temporal (`temporal.bundled`, optional)**: Runs `temporalio/auto-setup` in-cluster backed by your PostgreSQL instance so you do not need Temporal Cloud.

## Quick Start (AWS EKS + S3 + RDS + Bundled OSS Temporal)

Create your secrets out of band (or via External Secrets Operator / AWS Secrets Manager / Vault):

```sh
kubectl create namespace selfbench

kubectl -n selfbench create secret generic selfbench-shared \
  --from-literal=SELFBENCH_DATABASE_URL="postgres://selfbench:...@rds.internal:5432/selfbench?sslmode=require" \
  --from-literal=SELFBENCH_EVAL_CREDENTIAL_KEY="$(openssl rand -hex 32)" \
  --from-literal=SELFBENCH_SANDBOX_SECRET="$(openssl rand -base64 32)"

kubectl -n selfbench create secret generic selfbench-api \
  --from-literal=SELFBENCH_API_TOKEN="$(openssl rand -base64 32)" \
  --from-literal=SELFBENCH_SESSION_SECRET="$(openssl rand -base64 32)" \
  --from-literal=GITHUB_OAUTH_CLIENT_SECRET="..."

kubectl -n selfbench create secret generic temporal-db \
  --from-literal=TEMPORAL_DB_PASSWORD="..."
```

Install the chart (IRSA handles AWS S3 credentials automatically; omit `serviceAccount.annotations` and pass `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` for MinIO/Ceph):

```sh
helm upgrade --install selfbench infra/helm/selfbench -n selfbench \
  --set publicUrl="https://selfbench.internal.example" \
  --set serviceAccount.annotations."eks\.amazonaws\.com/role-arn"="arn:aws:iam::123456789012:role/selfbench" \
  --set artifacts.backend="s3" \
  --set artifacts.s3.bucket="company-selfbench-artifacts" \
  --set artifacts.s3.region="us-west-2" \
  --set bedrock.region="us-east-1" \
  --set temporal.bundled.enabled=true \
  --set temporal.bundled.dbHost="rds.internal" \
  --set temporal.bundled.existingPasswordSecret="temporal-db" \
  --set temporal.bundled.tls.enabled=true \
  --set secrets.existingSecret="selfbench-shared" \
  --set secrets.existingApiSecret="selfbench-api"
```

For full RDS certificate verification, mount the AWS RDS CA bundle in a Secret and pass `--set temporal.bundled.tls.existingCaSecret=rds-ca --set temporal.bundled.tls.verifyHost=true`.

## On-Prem / Air-Gapped Options

- **MinIO / Ceph RGW**: Set `artifacts.s3.endpoint="https://minio.internal:9000"` and `artifacts.s3.forcePathStyle=true`.
- **Air-gapped catalog**: Set `offlineCatalog=true` (`SELFBENCH_OFFLINE_CATALOG=true`) so pods never call public OpenRouter or Vercel AI Gateway catalogs on startup.
- **Internal package mirrors**: Set `extraPackageHosts="artifactory.internal,pypi.internal"` (`SELFBENCH_EXTRA_PACKAGE_HOSTS`) to allow greenfield tasks to fetch dependencies from internal registries.
- **Temporal mTLS**: Store `ca.crt`, `tls.crt`, and `tls.key` in a Kubernetes Secret and configure `temporal.tls.existingSecret`, `temporal.tls.caKey`, `temporal.tls.certKey`, and `temporal.tls.keyKey`.
- **Amazon Bedrock AssumeRole**: Put `DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID` and `DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY` in `secrets.existingSecret` (or `secrets.shared.*`) and optionally set `bedrock.region`.
- **Prebuilt task-image OCI registry (AWS ECR, Harbor, GHCR, `registry:2`)**: Set `taskImages.repository` (for example `123456789012.dkr.ecr.us-east-1.amazonaws.com/selfbench-tasks` or `harbor.internal/selfbench/tasks`). Auth auto-detects AWS ECR (via IRSA/Pod Identity), GCP Artifact Registry, Basic/Bearer (`SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME` + `SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD` in `secrets.existingSecret`), or anonymous (`none`), and can be forced with `taskImages.registryAuth`. For private HTTP `registry:2`, set `taskImages.registryInsecure=true`.
