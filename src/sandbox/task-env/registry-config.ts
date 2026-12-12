import { readFile } from "node:fs/promises";
import { sleep } from "../../lib/util.js";
import { parseTaskDockerfile } from "./dockerfile.js";
import { imageEnv, type RegistryLogin } from "./types.js";

const DOCKER_HUB = "registry-1.docker.io";
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const REGISTRY_RETRIES = 4;
const REGISTRY_WAIT_MS = 1000;

export interface ParsedImageRef {
  readonly host: string;
  readonly repository: string;
  readonly reference: string;
}

/** Splits an OCI image reference into registry host, repository path, and tag/digest. */
export function imageParts(image: string): ParsedImageRef {
  const at = image.indexOf("@");
  const name = at >= 0 ? image.slice(0, at) : image;
  const digest = at >= 0 ? image.slice(at + 1) : "";
  const slash = name.indexOf("/");
  const first = slash >= 0 ? name.slice(0, slash) : "";
  const rest = slash >= 0 ? name.slice(slash + 1) : "";
  let host: string;
  let repository: string;
  if (rest && (first.includes(".") || first.includes(":") || first === "localhost")) {
    host = first;
    repository = rest;
  } else {
    host = DOCKER_HUB;
    repository = name;
  }
  if (host === "docker.io" || host === "index.docker.io" || host === DOCKER_HUB) {
    host = DOCKER_HUB;
    if (!repository.includes("/")) repository = `library/${repository}`;
  }
  let tag = "latest";
  const lastSlash = repository.lastIndexOf("/");
  const colon = repository.indexOf(":", lastSlash + 1);
  if (colon >= 0) {
    tag = repository.slice(colon + 1);
    repository = repository.slice(0, colon);
  }
  return { host, repository, reference: digest || tag };
}

async function patientFetch(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
): Promise<Response> {
  for (let attempt = 0; attempt < REGISTRY_RETRIES; attempt += 1) {
    const response = await fetchFn(url, init);
    if (response.status !== 429 && response.status < 500) return response;
    const retryAfter = response.headers.get("retry-after") ?? "";
    const delayMs = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : REGISTRY_WAIT_MS * 2 ** attempt;
    await sleep(delayMs * (1 + Math.random() * 0.25));
  }
  return await fetchFn(url, init);
}

function basicAuthHeader(login?: Pick<RegistryLogin, "username" | "password">): string | undefined {
  if (!login) return undefined;
  return `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
}

async function fetchBearerToken(
  challenge: string,
  repository: string,
  login: Pick<RegistryLogin, "username" | "password"> | undefined,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const fields: Record<string, string> = {};
  for (const match of challenge.matchAll(/(\w+)="([^"]*)"/g)) {
    if (match[1] && match[2] !== undefined) fields[match[1]] = match[2];
  }
  const realm = fields.realm;
  if (!realm) throw new Error(`Registry auth challenge missing realm: ${challenge}`);
  const url = new URL(realm);
  url.searchParams.set("scope", fields.scope || `repository:${repository}:pull`);
  if (fields.service) url.searchParams.set("service", fields.service);
  const auth = basicAuthHeader(login);
  const response = await patientFetch(
    url.toString(),
    {
      headers: auth ? { authorization: auth } : {},
      signal: signal ?? AbortSignal.timeout(60_000),
    },
    fetchFn,
  );
  if (!response.ok) throw new Error(`Registry token request failed (${response.status})`);
  const body = (await response.json()) as { token?: string; access_token?: string };
  const token = body.token || body.access_token;
  if (!token) throw new Error("Registry token response missing token");
  return token;
}

export interface OciImageConfig {
  readonly Env?: readonly string[];
  readonly User?: string;
  readonly WorkingDir?: string;
}

/** Reads an OCI image's runtime config (Env, User, WorkingDir) from its registry. */
export async function fetchImageConfig(
  image: string,
  login?: Pick<RegistryLogin, "username" | "password">,
  options?: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<OciImageConfig> {
  const fetchFn = options?.fetch ?? fetch;
  const { host, repository, reference } = imageParts(image);
  const baseUrl = `https://${host}/v2/${repository}`;
  let bearer: string | undefined;
  const get = async (path: string, accept?: string): Promise<Response> => {
    const buildHeaders = (): Record<string, string> => ({
      ...(accept ? { accept } : {}),
      ...(bearer
        ? { authorization: `Bearer ${bearer}` }
        : login
          ? { authorization: basicAuthHeader(login) ?? "" }
          : {}),
    });
    let response = await patientFetch(
      `${baseUrl}${path}`,
      { headers: buildHeaders(), signal: options?.signal ?? AbortSignal.timeout(60_000) },
      fetchFn,
    );
    const challenge = response.headers.get("www-authenticate") ?? "";
    if (response.status === 401 && challenge.toLowerCase().startsWith("bearer ")) {
      bearer = await fetchBearerToken(challenge, repository, login, fetchFn, options?.signal);
      response = await patientFetch(
        `${baseUrl}${path}`,
        { headers: buildHeaders(), signal: options?.signal ?? AbortSignal.timeout(60_000) },
        fetchFn,
      );
    }
    if (!response.ok)
      throw new Error(`Registry GET ${path} for ${image} failed (${response.status})`);
    return response;
  };
  let manifest = (await (await get(`/manifests/${reference}`, MANIFEST_ACCEPT)).json()) as {
    manifests?: Array<{
      digest: string;
      platform?: { os?: string; architecture?: string };
    }>;
    config?: { digest: string };
  };
  if (Array.isArray(manifest.manifests)) {
    const amd64 = manifest.manifests.find(
      (entry) => entry.platform?.os === "linux" && entry.platform?.architecture === "amd64",
    );
    if (!amd64) throw new Error(`No linux/amd64 manifest found for ${image}`);
    manifest = (await (
      await get(`/manifests/${amd64.digest}`, MANIFEST_ACCEPT)
    ).json()) as typeof manifest;
  }
  const digest = manifest.config?.digest;
  if (!digest) return {};
  const blob = (await (await get(`/blobs/${digest}`)).json()) as { config?: OciImageConfig };
  return blob.config ?? {};
}

/** Resolves effective environment variables from a single-stage Dockerfile and its base image. */
export async function dockerfileEnv(
  dockerfilePath: string,
  options?: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<Record<string, string>> {
  const parsed = parseTaskDockerfile(await readFile(dockerfilePath, "utf8"));
  const inherited =
    parsed.baseImage && parsed.baseImage !== "scratch"
      ? imageEnv(await fetchImageConfig(parsed.baseImage, undefined, options))
      : {};
  const merged = { ...inherited };
  for (const [key, raw] of Object.entries(parsed.env)) {
    merged[key] = raw.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_, a, b) => {
        const name = String(a ?? b ?? "");
        return merged[name] ?? "";
      },
    );
  }
  return merged;
}
