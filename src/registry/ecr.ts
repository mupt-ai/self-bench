import {
  BatchDeleteImageCommand,
  CreateRepositoryCommand,
  ECRClient,
  GetAuthorizationTokenCommand,
  ListImagesCommand,
} from "@aws-sdk/client-ecr";
import { parseOciRepository } from "../contracts/config/task-images.js";
import type { DockerCredentials, OciRegistryClient } from "./types.js";
import { createOciV2Fetcher, OCI_MANIFEST_ACCEPT } from "./v2-http.js";

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
// ECR authorization tokens last 12 hours; refresh 15 minutes before expiry.
const ECR_REFRESH_MARGIN_MS = 15 * 60 * 1000;
const FALLBACK_ECR_TTL_MS = 60 * 60 * 1000;

export interface EcrApi {
  send(command: unknown): Promise<unknown>;
}

export interface AwsEcrRegistryOptions {
  readonly repository: string;
  readonly accountId: string;
  readonly region: string;
  readonly insecure?: boolean;
  readonly fetch?: typeof fetch;
  readonly ecrClient?: EcrApi;
}

interface CachedEcrAuth {
  readonly credentials: DockerCredentials;
  readonly expiresAt: number;
}

function errorName(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

function decodeEcrToken(authorizationToken: string): DockerCredentials {
  const decoded = Buffer.from(authorizationToken, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0) throw new Error("AWS ECR returned a malformed authorization token");
  return {
    username: decoded.slice(0, separator),
    password: decoded.slice(separator + 1),
  };
}

/**
 * AWS ECR client: authenticates via the standard AWS SDK credential chain (IRSA, EKS Pod Identity,
 * instance roles, env vars), caches the 12-hour ECR token, and uses ECR APIs for repository
 * creation and image lifecycle cleanup.
 */
export function createAwsEcrRegistryClient(options: AwsEcrRegistryOptions): OciRegistryClient {
  const parsed = parseOciRepository(options.repository);
  if (!parsed) throw new Error(`Invalid OCI repository: ${options.repository}`);
  const scheme = options.insecure ? "http" : "https";
  const ecr: EcrApi = options.ecrClient ?? new ECRClient({ region: options.region });

  let cached: CachedEcrAuth | undefined;
  let inflight: Promise<DockerCredentials> | undefined;

  async function getCredentials(): Promise<DockerCredentials> {
    if (cached && cached.expiresAt - ECR_REFRESH_MARGIN_MS > Date.now()) {
      return cached.credentials;
    }
    if (!inflight) {
      inflight = (async () => {
        const result = (await ecr.send(new GetAuthorizationTokenCommand({}))) as {
          authorizationData?: { authorizationToken?: string; expiresAt?: Date }[];
        };
        const entry = result.authorizationData?.[0];
        if (!entry?.authorizationToken) {
          throw new Error("AWS ECR GetAuthorizationToken returned no authorization data");
        }
        const credentials = decodeEcrToken(entry.authorizationToken);
        const expiresAt = entry.expiresAt
          ? entry.expiresAt.getTime()
          : Date.now() + FALLBACK_ECR_TTL_MS;
        cached = { credentials, expiresAt };
        return credentials;
      })().finally(() => {
        inflight = undefined;
      });
    }
    return await inflight;
  }

  const fetchV2 = createOciV2Fetcher({
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    credentials: getCredentials,
    invalidateCredentials: () => {
      cached = undefined;
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  async function childDigests(name: string, rootDigest: string): Promise<string[]> {
    const children = new Set<string>();
    const pending = [rootDigest];
    const visited = new Set<string>([rootDigest]);
    for (let next = pending.pop(); next; next = pending.pop()) {
      const response = await fetchV2(name, `manifests/${next}`, {
        method: "GET",
        headers: { accept: OCI_MANIFEST_ACCEPT },
      });
      if (response.status === 404) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`AWS ECR answered ${response.status} reading manifest ${name}@${next}`);
      }
      const manifest = (await response.json().catch(() => ({}))) as {
        manifests?: { digest?: string }[];
      };
      for (const entry of manifest.manifests ?? []) {
        if (!entry.digest || !SHA256_DIGEST.test(entry.digest)) continue;
        children.add(entry.digest);
        if (!visited.has(entry.digest)) {
          visited.add(entry.digest);
          pending.push(entry.digest);
        }
      }
    }
    return [...children];
  }

  async function batchDelete(
    repositoryName: string,
    digests: readonly string[],
    ignoredFailureCodes: ReadonlySet<string>,
  ): Promise<void> {
    for (let offset = 0; offset < digests.length; offset += 100) {
      const chunk = digests.slice(offset, offset + 100);
      try {
        const result = (await ecr.send(
          new BatchDeleteImageCommand({
            registryId: options.accountId,
            repositoryName,
            imageIds: chunk.map((imageDigest) => ({ imageDigest })),
          }),
        )) as {
          failures?: { failureCode?: string; failureReason?: string }[];
        };
        const realFailures = (result.failures ?? []).filter(
          (failure) => !failure.failureCode || !ignoredFailureCodes.has(failure.failureCode),
        );
        if (realFailures.length > 0) {
          const detail = realFailures
            .map((failure) => failure.failureReason ?? failure.failureCode ?? "unknown error")
            .join("; ");
          throw new Error(`AWS ECR failed deleting task image(s): ${detail}`);
        }
      } catch (error) {
        if (errorName(error) === "RepositoryNotFoundException") return;
        throw error;
      }
    }
  }

  return {
    repository: options.repository,
    host: parsed.host,
    apiHost: parsed.apiHost,
    scheme,
    repositoryPath: parsed.path,
    managedCleanup: true,
    fetchV2,
    dockerCredentials: getCredentials,
    childDigests,
    async ensureRepository(name) {
      const repositoryName = `${parsed.path}/${name}`;
      try {
        await ecr.send(
          new CreateRepositoryCommand({
            repositoryName,
            imageTagMutability: "IMMUTABLE",
          }),
        );
      } catch (error) {
        const kind = errorName(error);
        // Existing repos are expected on retries; AccessDenied is tolerated because operators
        // may rely on ECR Repository Creation Templates instead of granting ecr:CreateRepository.
        if (kind === "RepositoryAlreadyExistsException" || kind === "AccessDeniedException") return;
        throw error;
      }
    },
    async listDigests(name) {
      const repositoryName = `${parsed.path}/${name}`;
      const digests = new Set<string>();
      let nextToken: string | undefined;
      try {
        do {
          const result = (await ecr.send(
            new ListImagesCommand({
              registryId: options.accountId,
              repositoryName,
              ...(nextToken ? { nextToken } : {}),
            }),
          )) as {
            imageIds?: { imageDigest?: string }[];
            nextToken?: string;
          };
          for (const image of result.imageIds ?? []) {
            if (image.imageDigest && SHA256_DIGEST.test(image.imageDigest)) {
              digests.add(image.imageDigest);
            }
          }
          nextToken = result.nextToken;
        } while (nextToken);
      } catch (error) {
        if (errorName(error) === "RepositoryNotFoundException") return [];
        throw error;
      }
      return [...digests];
    },
    async deleteDigest(name, digest, protectedDigests) {
      const repositoryName = `${parsed.path}/${name}`;
      // Inspect child manifests before deleting an OCI index so unreferenced children are removed
      // too, while any protected or still-referenced child stays intact.
      const children = (await childDigests(name, digest)).filter(
        (child) => !protectedDigests?.has(child),
      );
      await batchDelete(repositoryName, [digest], new Set(["ImageNotFound"]));
      if (children.length > 0) {
        await batchDelete(
          repositoryName,
          children,
          new Set(["ImageNotFound", "ImageReferencedByManifestList"]),
        );
      }
    },
  };
}
