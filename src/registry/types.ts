/** Basic-auth username/password pair for OCI `/v2/` and Docker CLI logins. */
export interface DockerCredentials {
  readonly username: string;
  readonly password: string;
}

/**
 * Upstream OCI Distribution v2 registry client for SelfBench's task-image repository.
 * Backends implement GCP Artifact Registry, AWS ECR, Basic/Bearer OCI (Harbor, GHCR,
 * Artifactory, authenticated `registry:2`), and anonymous OCI (`none`).
 */
export interface OciRegistryClient {
  /** Configured repository prefix (`<host>[:<port>]/<path>`). */
  readonly repository: string;
  /** Host as written in `repository` (used for Docker CLI `auths` keys). */
  readonly host: string;
  /** Registry API host (`docker.io` / `index.docker.io` resolve to `registry-1.docker.io`). */
  readonly apiHost: string;
  /** `https` by default, or `http` when `SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE=true`. */
  readonly scheme: "https" | "http";
  /** Repository path prefix on `apiHost` (without leading or trailing slashes). */
  readonly repositoryPath: string;
  /** Whether SelfBench deletes rejected/superseded images in this registry automatically. */
  readonly managedCleanup: boolean;
  /**
   * Sends an authenticated OCI Distribution v2 request for `<repositoryPath>/<name>/<suffix>`.
   * Handles upstream Basic auth and RFC 6750 / Docker `WWW-Authenticate: Bearer` token exchange.
   */
  fetchV2(name: string, suffix: string, init?: RequestInit): Promise<Response>;
  /**
   * Credentials for `docker push` via a temporary `DOCKER_CONFIG`, or `undefined` when
   * unauthenticated (`none`) so the worker's host Docker login applies unchanged.
   */
  dockerCredentials(): Promise<DockerCredentials | undefined>;
  /**
   * Ensures `<repositoryPath>/<name>` exists before `docker push` on registries that require
   * explicit repository creation (AWS ECR); omitted on registries that auto-create on push.
   */
  ensureRepository?(name: string): Promise<void>;
  /** Lists every image digest stored under `<repository>/<name>`. */
  listDigests(name: string): Promise<string[]>;
  /**
   * Lists child manifest digests referenced by an OCI index / manifest list `digest` under
   * `<repository>/<name>`, when the registry tracks child manifests separately (AWS ECR).
   */
  childDigests?(name: string, digest: string): Promise<string[]>;
  /** Deletes one image digest under `<repository>/<name>`; missing images succeed silently. */
  deleteDigest(name: string, digest: string, protectedDigests?: ReadonlySet<string>): Promise<void>;
}
