import type { DockerCredentials } from "./types.js";

export const OCI_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const TOKEN_CACHE_MAX = 256;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const MIN_TOKEN_TTL_MS = 5_000;
const MAX_TOKEN_TTL_MS = 300_000;
const DEFAULT_TOKEN_TTL_MS = 60_000;

export interface OciV2HttpOptions {
  readonly apiHost: string;
  readonly scheme: "https" | "http";
  readonly repositoryPath: string;
  readonly credentials: () => Promise<DockerCredentials | undefined>;
  /** Called on a non-Bearer 401 so short-lived credential caches (e.g. ECR) refresh and retry once. */
  readonly invalidateCredentials?: () => void;
  readonly fetch?: typeof fetch;
}

interface CachedBearer {
  readonly token: string;
  readonly expiresAt: number;
}

function basicHeader(credentials: DockerCredentials): string {
  return `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
}

/**
 * Parses a `WWW-Authenticate: Bearer realm="...",service="...",scope="..."` challenge.
 * Returns `undefined` for non-Bearer challenges or missing `realm`.
 */
function parseBearerChallenge(
  header: string | null,
): { readonly realm: string; readonly service?: string; readonly scope?: string } | undefined {
  if (!header || !/^Bearer\s/i.test(header)) return undefined;
  const params = Object.fromEntries(
    [...header.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
  );
  if (!params.realm) return undefined;
  return {
    realm: params.realm,
    ...(params.service ? { service: params.service } : {}),
    ...(params.scope ? { scope: params.scope } : {}),
  };
}

function defaultScope(fullRepo: string, method: string): string {
  const action =
    method === "DELETE" ? "delete" : method === "GET" || method === "HEAD" ? "pull" : "pull,push";
  return `repository:${fullRepo}:${action}`;
}

/**
 * Creates a reusable OCI Distribution v2 fetcher that supports Basic auth, anonymous access,
 * and automatic `WWW-Authenticate: Bearer` token exchange (Harbor, GHCR, Artifactory, Docker Hub).
 */
export function createOciV2Fetcher(
  options: OciV2HttpOptions,
): (name: string, suffix: string, init?: RequestInit) => Promise<Response> {
  const call = options.fetch ?? fetch;
  const tokens = new Map<string, CachedBearer>();

  function getCached(scope: string): string | undefined {
    const entry = tokens.get(scope);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      tokens.delete(scope);
      return undefined;
    }
    return entry.token;
  }

  function setCached(scope: string, token: string, ttlMs: number): void {
    if (tokens.size >= TOKEN_CACHE_MAX) {
      const oldest = tokens.keys().next().value;
      if (oldest) tokens.delete(oldest);
    }
    tokens.set(scope, { token, expiresAt: Date.now() + ttlMs });
  }

  async function exchangeBearer(
    challengeHeader: string | null,
    fullRepo: string,
    method: string,
    credentials: DockerCredentials | undefined,
  ): Promise<{ readonly token: string; readonly scope: string } | undefined> {
    const challenge = parseBearerChallenge(challengeHeader);
    if (!challenge) return undefined;
    let realmUrl: URL;
    try {
      realmUrl = new URL(challenge.realm);
    } catch {
      return undefined;
    }
    const allowedProtocol =
      realmUrl.protocol === "https:" ||
      (options.scheme === "http" && realmUrl.protocol === "http:");
    if (!allowedProtocol) return undefined;
    const scope = challenge.scope ?? defaultScope(fullRepo, method);
    if (challenge.service) realmUrl.searchParams.set("service", challenge.service);
    realmUrl.searchParams.set("scope", scope);
    const headers: Record<string, string> = {};
    if (credentials) headers.authorization = basicHeader(credentials);
    const response = await call(realmUrl.toString(), {
      method: "GET",
      headers,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body = (await response.json().catch(() => ({}))) as {
      token?: unknown;
      access_token?: unknown;
      expires_in?: unknown;
    };
    const token = body.token ?? body.access_token;
    if (typeof token !== "string" || !token) return undefined;
    const rawSeconds = typeof body.expires_in === "number" ? body.expires_in : undefined;
    const ttlMs =
      rawSeconds !== undefined && Number.isFinite(rawSeconds)
        ? Math.min(
            MAX_TOKEN_TTL_MS,
            Math.max(MIN_TOKEN_TTL_MS, rawSeconds * 1000 - TOKEN_REFRESH_MARGIN_MS),
          )
        : DEFAULT_TOKEN_TTL_MS;
    setCached(scope, token, ttlMs);
    return { token, scope };
  }

  return async function fetchV2(
    name: string,
    suffix: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const fullRepo = `${options.repositoryPath}/${name}`;
    const url = `${options.scheme}://${options.apiHost}/v2/${fullRepo}/${suffix}`;
    const method = (init.method ?? "GET").toUpperCase();
    const pullScope = `repository:${fullRepo}:pull`;
    const cached = method === "GET" || method === "HEAD" ? getCached(pullScope) : undefined;
    let credentials: DockerCredentials | undefined;
    const headers = new Headers(init.headers);
    if (cached) {
      headers.set("authorization", `Bearer ${cached}`);
    } else {
      credentials = await options.credentials();
      if (credentials) headers.set("authorization", basicHeader(credentials));
    }

    const first = await call(url, { ...init, headers });
    if (first.status !== 401) return first;

    const challenge = first.headers.get("www-authenticate");
    if (cached) tokens.delete(pullScope);
    if (credentials === undefined) credentials = await options.credentials();

    const exchanged = await exchangeBearer(challenge, fullRepo, method, credentials);
    if (exchanged) {
      await first.body?.cancel();
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set("authorization", `Bearer ${exchanged.token}`);
      return await call(url, { ...init, headers: retryHeaders });
    }
    // If a cached Bearer token expired on a Basic-only registry, retry once with Basic auth.
    if (cached && credentials) {
      await first.body?.cancel();
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set("authorization", basicHeader(credentials));
      return await call(url, { ...init, headers: retryHeaders });
    }
    // If short-lived Basic credentials (e.g. cached ECR token) were rejected, refresh and retry once.
    if (options.invalidateCredentials) {
      options.invalidateCredentials();
      const refreshed = await options.credentials();
      if (refreshed) {
        await first.body?.cancel();
        const retryHeaders = new Headers(init.headers);
        retryHeaders.set("authorization", basicHeader(refreshed));
        return await call(url, { ...init, headers: retryHeaders });
      }
    }
    return first;
  };
}

/** Extracts the query string of a `Link: <...>; rel="next"` header on the same origin. */
function nextTagsQuery(
  linkHeader: string | null,
  apiHost: string,
  scheme: "https" | "http",
): string | undefined {
  if (!linkHeader) return undefined;
  const match = /<([^>]+)>(?:;\s*[^,;]*)*;\s*rel="?next"?/i.exec(linkHeader);
  if (!match?.[1]) return undefined;
  try {
    const base = `${scheme}://${apiHost}`;
    const next = new URL(match[1], base);
    if (next.origin !== base) return undefined;
    return next.search || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lists image digests under `<repository>/<name>` using OCI Distribution v2 `tags/list`
 * followed by `HEAD manifests/<tag>`. Returns an empty list if the repository has no tags yet.
 */
export async function listOciTagsDigests(
  fetchV2: (name: string, suffix: string, init?: RequestInit) => Promise<Response>,
  apiHost: string,
  scheme: "https" | "http",
  name: string,
): Promise<string[]> {
  const tags: string[] = [];
  let query = "";
  const seenQueries = new Set<string>();
  for (;;) {
    const response = await fetchV2(name, `tags/list${query}`, { method: "GET" });
    if (response.status === 404) {
      await response.body?.cancel();
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`OCI registry answered ${response.status} listing tags for ${name}`);
    }
    const body = (await response.json()) as { tags?: string[] | null };
    for (const tag of body.tags ?? []) {
      if (typeof tag === "string" && tag) tags.push(tag);
    }
    const next = nextTagsQuery(response.headers.get("link"), apiHost, scheme);
    if (!next || seenQueries.has(next)) break;
    seenQueries.add(next);
    query = next;
  }
  const digests = new Set<string>();
  for (const tag of tags) {
    const head = await fetchV2(name, `manifests/${encodeURIComponent(tag)}`, {
      method: "HEAD",
      headers: { accept: OCI_MANIFEST_ACCEPT },
    });
    await head.body?.cancel();
    if (head.status === 404) continue;
    if (!head.ok) {
      throw new Error(`OCI registry answered ${head.status} reading digest for ${name}:${tag}`);
    }
    const digest = head.headers.get("docker-content-digest");
    if (digest && SHA256_DIGEST.test(digest)) digests.add(digest);
  }
  return [...digests];
}

/**
 * Deletes one image manifest by digest via OCI Distribution v2 `DELETE /v2/.../manifests/<digest>`.
 * Tolerates `404` (already gone) and `405` (registry has manifest deletion disabled).
 */
export async function deleteOciManifest(
  fetchV2: (name: string, suffix: string, init?: RequestInit) => Promise<Response>,
  name: string,
  digest: string,
): Promise<void> {
  const response = await fetchV2(name, `manifests/${digest}`, { method: "DELETE" });
  await response.body?.cancel();
  if (response.ok || response.status === 404) return;
  if (response.status === 405) {
    console.warn(`OCI registry returned 405 deleting ${name}@${digest}; skipping remote delete`);
    return;
  }
  throw new Error(`OCI registry answered ${response.status} deleting a task image`);
}
