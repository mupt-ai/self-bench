import { parseOciRepository } from "../contracts/config/task-images.js";
import { googleAccessToken } from "../lib/google-access-token.js";
import type { OciRegistryClient } from "./types.js";
import { createOciV2Fetcher } from "./v2-http.js";

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface GcpRegistryOptions {
  readonly repository: string;
  readonly insecure?: boolean;
  readonly token?: () => Promise<string>;
  readonly fetch?: typeof fetch;
}

function artifactRegistryPackageUrl(repository: string, name: string, suffix: string): string {
  const parsed = parseOciRepository(repository);
  const [project, repoId, ...rest] = parsed?.path.split("/") ?? [];
  const location = parsed?.host.replace(/-docker\.pkg\.dev$/, "");
  if (!parsed || !project || !repoId || rest.length > 0 || location === parsed.host) {
    throw new Error("Not an Artifact Registry repository");
  }
  return (
    `https://artifactregistry.googleapis.com/v1/projects/${project}/locations/${location}` +
    `/repositories/${repoId}/packages/${encodeURIComponent(name)}${suffix}`
  );
}

/**
 * GCP Artifact Registry client: uses `oauth2accesstoken` Basic auth for `/v2/` pulls and Docker
 * pushes, and the Artifact Registry REST API (`Bearer` token) for listing and deleting versions.
 */
export function createGcpArtifactRegistryClient(options: GcpRegistryOptions): OciRegistryClient {
  const parsed = parseOciRepository(options.repository);
  if (!parsed) throw new Error(`Invalid OCI repository: ${options.repository}`);
  const scheme = options.insecure ? "http" : "https";
  const token = options.token ?? googleAccessToken;
  const call = options.fetch ?? fetch;
  const fetchV2 = createOciV2Fetcher({
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    credentials: async () => ({ username: "oauth2accesstoken", password: await token() }),
    fetch: call,
  });

  return {
    repository: options.repository,
    host: parsed.host,
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    managedCleanup: true,
    fetchV2,
    dockerCredentials: async () => ({ username: "oauth2accesstoken", password: await token() }),
    async listDigests(name) {
      const digests: string[] = [];
      let page = "";
      do {
        const url = new URL(artifactRegistryPackageUrl(options.repository, name, "/versions"));
        url.searchParams.set("pageSize", "1000");
        if (page) url.searchParams.set("pageToken", page);
        const response = await call(url, {
          headers: { authorization: `Bearer ${await token()}` },
        });
        if (response.status === 404) return digests;
        if (!response.ok) {
          throw new Error(`Artifact Registry answered ${response.status} listing task images`);
        }
        const body = (await response.json()) as {
          versions?: { name?: string }[];
          nextPageToken?: string;
        };
        for (const version of body.versions ?? []) {
          const digest = version.name?.slice(version.name.lastIndexOf("/") + 1);
          if (digest && SHA256_DIGEST.test(digest)) digests.push(digest);
        }
        page = body.nextPageToken ?? "";
      } while (page);
      return digests;
    },
    async deleteDigest(name, digest) {
      const url = artifactRegistryPackageUrl(
        options.repository,
        name,
        `/versions/${digest}?force=true`,
      );
      const response = await call(url, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await token()}` },
      });
      if (!response.ok && response.status !== 404) {
        throw new Error(`Artifact Registry answered ${response.status} deleting a task image`);
      }
    },
  };
}
