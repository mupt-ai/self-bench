import { z } from "zod";
import { fail } from "../../lib/util.js";

const emptyStringAsUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const optional = z.preprocess(emptyStringAsUndefined, z.string().trim().optional());

export const taskImageEnvironmentSchema = z.object({
  // Where every task's images live, by digest; the API serves pulls from it.
  SELFBENCH_TASK_IMAGE_REPOSITORY: optional,
  // Upstream OCI registry auth: auto-detected from repository/credentials when unset.
  SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: z.preprocess(
    emptyStringAsUndefined,
    z.enum(["gcp", "aws-ecr", "basic", "none"]).optional(),
  ),
  // Static credentials for OCI registries using Basic or Bearer token exchange (Harbor, GHCR, etc.).
  SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME: optional,
  SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD: optional,
  // Plaintext HTTP for internal/local OCI registries (e.g. registry:2 inside a private network).
  SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE: z.preprocess(
    emptyStringAsUndefined,
    z.enum(["true", "false"]).optional(),
  ),
  // What builds them before a task's checks: Google Cloud Build, or the worker's own Docker.
  SELFBENCH_TASK_IMAGE_BUILDER: z.preprocess(
    emptyStringAsUndefined,
    z.enum(["cloud-build", "docker"]).optional(),
  ),
  // A repository with mutable tags for the builds' layer cache.
  SELFBENCH_TASK_IMAGE_CACHE: optional,
  // An Artifact Registry remote repository of Docker Hub, which builds pull base images through.
  SELFBENCH_DOCKER_HUB_MIRROR: optional,
  // Cloud Build's own identity, and the bucket its logs go to.
  SELFBENCH_CLOUD_BUILD_SERVICE_ACCOUNT: optional,
  SELFBENCH_CLOUD_BUILD_LOGS_BUCKET: optional,
});

type CloudBuild = {
  readonly kind: "cloud-build";
  readonly project: string;
  readonly region: string;
  readonly serviceAccount: string;
  readonly logsBucket: string;
  readonly mirror?: string;
};

/** How task images are built; without a builder, Harbor builds a task's Dockerfiles itself. */
export type TaskImageBuilderConfig = (CloudBuild | { readonly kind: "docker" }) & {
  readonly cache?: string;
};

type TaskImageRegistryAuth =
  | { readonly kind: "gcp" }
  | { readonly kind: "aws-ecr"; readonly accountId: string; readonly region: string }
  | { readonly kind: "basic"; readonly username: string; readonly password: string }
  | { readonly kind: "none" };

export interface TaskImageConfig {
  /** OCI repository prefix (`<host>[:<port>]/<path>`) where task images live by digest. */
  readonly repository: string;
  readonly auth: TaskImageRegistryAuth;
  /** Use plaintext HTTP instead of HTTPS when talking to the upstream registry. */
  readonly insecure?: boolean;
  readonly builder?: TaskImageBuilderConfig;
}

const ARTIFACT_REGISTRY = /^([a-z0-9-]+)-docker\.pkg\.dev\/([a-z0-9-]+)\/([a-z0-9._-]+)$/;
const AWS_ECR_REGISTRY =
  /^([0-9]{12})\.dkr\.ecr(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?\/(.+)$/;
const OCI_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const OCI_HOST =
  "(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::[0-9]{1,5})?";
const OCI_REPOSITORY = new RegExp(`^(${OCI_HOST})/((?:${OCI_COMPONENT})(?:/${OCI_COMPONENT})*)$`);

export interface ParsedOciRepository {
  readonly host: string;
  /** Registry API host (`docker.io` / `index.docker.io` resolve to `registry-1.docker.io`). */
  readonly apiHost: string;
  readonly path: string;
}

/** Parses an OCI repository prefix (`<host>[:<port>]/<path>`), rejecting schemes, tags, and digests. */
export function parseOciRepository(repository: string): ParsedOciRepository | undefined {
  const match = OCI_REPOSITORY.exec(repository);
  const host = match?.[1];
  const path = match?.[2];
  if (!host || !path) return undefined;
  if (!/[.:]|^localhost$/.test(host)) return undefined;
  const colon = host.indexOf(":");
  if (colon !== -1) {
    const port = Number(host.slice(colon + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  }
  const apiHost =
    host === "docker.io" || host === "index.docker.io" ? "registry-1.docker.io" : host;
  return { host, apiHost, path };
}

function parseArtifactRegistry(
  repository: string,
):
  | { readonly region: string; readonly project: string; readonly repositoryId: string }
  | undefined {
  const match = ARTIFACT_REGISTRY.exec(repository);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return { region: match[1], project: match[2], repositoryId: match[3] };
}

function parseAwsEcrRepository(
  repository: string,
): { readonly accountId: string; readonly region: string } | undefined {
  const match = AWS_ECR_REGISTRY.exec(repository);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return { accountId: match[1], region: match[2] };
}

function resolveRegistryAuth(
  repository: string,
  value: z.infer<typeof taskImageEnvironmentSchema>,
): TaskImageRegistryAuth {
  const username = value.SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME;
  const password = value.SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD;
  if ((username && !password) || (!username && password)) {
    fail(
      "SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME and SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD must both be set",
    );
  }
  const explicit = value.SELFBENCH_TASK_IMAGE_REGISTRY_AUTH;
  if (explicit) {
    if (explicit !== "basic" && (username || password)) {
      fail(
        "SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME and SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD only apply to basic registry auth",
      );
    }
    switch (explicit) {
      case "gcp":
        if (!parseArtifactRegistry(repository))
          fail(
            "GCP registry auth requires SELFBENCH_TASK_IMAGE_REPOSITORY to be <region>-docker.pkg.dev/<project>/<repository>",
          );
        return { kind: "gcp" };
      case "aws-ecr": {
        const ecr = parseAwsEcrRepository(repository);
        if (!ecr)
          fail(
            "AWS ECR auth requires SELFBENCH_TASK_IMAGE_REPOSITORY to be <account>.dkr.ecr.<region>.amazonaws.com/<path>",
          );
        return { kind: "aws-ecr", ...ecr };
      }
      case "basic":
        if (!username || !password)
          fail(
            "Basic registry auth requires SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME and SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD",
          );
        return { kind: "basic", username, password };
      case "none":
        return { kind: "none" };
    }
  }
  if (username && password) return { kind: "basic", username, password };
  if (parseArtifactRegistry(repository)) return { kind: "gcp" };
  const ecr = parseAwsEcrRepository(repository);
  if (ecr) return { kind: "aws-ecr", ...ecr };
  return { kind: "none" };
}

export function taskImageConfig(
  value: z.infer<typeof taskImageEnvironmentSchema>,
): TaskImageConfig | undefined {
  const repository = value.SELFBENCH_TASK_IMAGE_REPOSITORY;
  const kind = value.SELFBENCH_TASK_IMAGE_BUILDER;
  if (!repository) {
    if (kind) fail("SELFBENCH_TASK_IMAGE_BUILDER needs SELFBENCH_TASK_IMAGE_REPOSITORY");
    if (
      value.SELFBENCH_TASK_IMAGE_REGISTRY_AUTH ||
      value.SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME ||
      value.SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD ||
      value.SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE === "true"
    ) {
      fail("SELFBENCH_TASK_IMAGE_REGISTRY_* settings need SELFBENCH_TASK_IMAGE_REPOSITORY");
    }
    return undefined;
  }
  if (!parseOciRepository(repository)) {
    fail("SELFBENCH_TASK_IMAGE_REPOSITORY must be <host>[:<port>]/<path>");
  }
  const auth = resolveRegistryAuth(repository, value);
  const insecure = value.SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE === "true";
  const base = { repository, auth, ...(insecure ? { insecure } : {}) };
  const cache = value.SELFBENCH_TASK_IMAGE_CACHE ? { cache: value.SELFBENCH_TASK_IMAGE_CACHE } : {};
  if (!kind) return base;
  if (kind === "docker") return { ...base, builder: { kind, ...cache } };
  const registry = parseArtifactRegistry(repository);
  if (!registry)
    fail(
      "SELFBENCH_TASK_IMAGE_REPOSITORY must be <region>-docker.pkg.dev/<project>/<repository> for Cloud Build",
    );
  const serviceAccount = value.SELFBENCH_CLOUD_BUILD_SERVICE_ACCOUNT;
  const logsBucket = value.SELFBENCH_CLOUD_BUILD_LOGS_BUCKET;
  if (!serviceAccount || !logsBucket)
    fail(
      "Cloud Build needs SELFBENCH_CLOUD_BUILD_SERVICE_ACCOUNT and SELFBENCH_CLOUD_BUILD_LOGS_BUCKET",
    );
  return {
    ...base,
    builder: {
      kind,
      project: registry.project,
      region: registry.region,
      serviceAccount,
      logsBucket,
      ...(value.SELFBENCH_DOCKER_HUB_MIRROR ? { mirror: value.SELFBENCH_DOCKER_HUB_MIRROR } : {}),
      ...cache,
    },
  };
}
