import { parseOciRepository } from "../contracts/config/task-images.js";
import type { DockerCredentials, OciRegistryClient } from "./types.js";
import { createOciV2Fetcher, deleteOciManifest, listOciTagsDigests } from "./v2-http.js";

export interface GenericOciRegistryOptions {
  readonly repository: string;
  readonly credentials?: DockerCredentials;
  readonly insecure?: boolean;
  readonly fetch?: typeof fetch;
}

/**
 * Generic OCI Distribution v2 client for Harbor, GHCR, JFrog Artifactory, Quay, GitLab,
 * Docker Hub, and self-hosted `registry:2` (authenticated Basic/Bearer or anonymous).
 */
export function createGenericOciRegistryClient(
  options: GenericOciRegistryOptions,
): OciRegistryClient {
  const parsed = parseOciRepository(options.repository);
  if (!parsed) throw new Error(`Invalid OCI repository: ${options.repository}`);
  const scheme = options.insecure ? "http" : "https";
  const credentials = options.credentials;
  const fetchV2 = createOciV2Fetcher({
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    credentials: async () => credentials,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  return {
    repository: options.repository,
    host: parsed.host,
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    // Unauthenticated local/dev registries keep their images so offline row reconciliation works;
    // authenticated registries (Harbor, GHCR, Artifactory) clean up superseded/rejected images.
    managedCleanup: credentials !== undefined,
    fetchV2,
    dockerCredentials: async () => credentials,
    listDigests: (name) => listOciTagsDigests(fetchV2, parsed.apiHost, scheme, name),
    deleteDigest: (name, digest) => deleteOciManifest(fetchV2, name, digest),
  };
}
