import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isCustomerGrantPassword } from "../../db/registry-grants.js";
import type { OciRegistryClient } from "../../registry/types.js";
import { OCI_MANIFEST_ACCEPT } from "../../registry/v2-http.js";
import {
  LINK_PASSWORD,
  type RegistryGrant,
  readImageLink,
  readRegistryGrant,
} from "../../sandbox/registry-grant.js";

// The OCI distribution grammar for repository names; never `..` or an empty segment.
const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const ROUTE = new RegExp(
  `^/v2/(${COMPONENT}(?:/${COMPONENT})*)/(manifests|blobs)/(sha256:[0-9a-f]{64})$`,
);
const PASSED_HEADERS = ["content-type", "content-length", "docker-content-digest", "etag"];
const CLOSURE_CACHE = 256;

/** Upstream OCI repository the `/v2/` endpoint serves from, with the API's own credentials. */
export interface TaskImageUpstream {
  readonly client: Pick<OciRegistryClient, "apiHost" | "scheme" | "fetchV2">;
  /** A customer's grant (db/registry-grants.ts), looked up on every request so revoking is immediate. */
  readonly customerGrant?: (password: string) => Promise<RegistryGrant | undefined>;
}

/**
 * A read-only OCI Distribution v2 registry for task images, so a sandbox provider in a user's own
 * account (or a customer export) can pull a task's verified image without holding credentials for
 * the whole repository. Callers log in with a pull grant (see registry-grant.ts) and may fetch
 * only the manifests and blobs of the images it names, by digest. Upstream blob redirects (e.g.
 * Artifact Registry download URLs or AWS ECR presigned S3 URLs) are forwarded as 307s so layers
 * never stream through the API; registries that serve blobs directly (e.g. `registry:2` or
 * local-storage Harbor) stream through with 200. A link (registry-grant.ts) carries its grant in
 * the repository name and needs no login.
 */
export function taskImageRegistry(upstream: TaskImageUpstream) {
  const { client } = upstream;
  // Every digest an image's manifest names, so a grant reaches exactly that image's content.
  const closures = new Map<string, Promise<Set<string>>>();

  async function get(name: string, kind: string, digest: string, init: RequestInit = {}) {
    return await client.fetchV2(name, `${kind}/${digest}`, {
      ...init,
      headers: {
        ...(kind === "manifests" ? { accept: OCI_MANIFEST_ACCEPT } : {}),
        ...init.headers,
      },
    });
  }

  async function resolve(name: string, digest: string): Promise<Set<string>> {
    const found = new Set<string>([digest]);
    const pending = [digest];
    for (let next = pending.pop(); next; next = pending.pop()) {
      const response = await get(name, "manifests", next);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`manifest ${name}@${next}: HTTP ${response.status}`);
      }
      const manifest = (await response.json()) as {
        manifests?: { digest: string }[];
        config?: { digest: string };
        layers?: { digest: string }[];
      };
      for (const child of manifest.manifests ?? []) {
        if (!found.has(child.digest)) pending.push(child.digest);
        found.add(child.digest);
      }
      for (const blob of [manifest.config, ...(manifest.layers ?? [])])
        if (blob) found.add(blob.digest);
    }
    return found;
  }

  function closure(name: string, digest: string): Promise<Set<string>> {
    const key = `${name}@${digest}`;
    let cached = closures.get(key);
    if (!cached) {
      cached = resolve(name, digest);
      cached.catch(() => closures.delete(key));
      if (closures.size >= CLOSURE_CACHE) {
        const oldest = closures.keys().next().value;
        if (oldest) closures.delete(oldest);
      }
      closures.set(key, cached);
    }
    return cached;
  }

  async function permits(grant: RegistryGrant, name: string, digest: string): Promise<boolean> {
    for (const image of grant.images) {
      const [granted, root] = image.split("@");
      if (granted === name && root && (await closure(name, root)).has(digest)) return true;
    }
    return false;
  }

  return async function handle(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    secret: string,
  ): Promise<boolean> {
    if (url.pathname !== "/v2" && !url.pathname.startsWith("/v2/")) return false;
    const headers = { "docker-distribution-api-version": "registry/2.0" };
    if (request.method !== "GET" && request.method !== "HEAD") {
      registryError(response, 405, "UNSUPPORTED", "read-only registry", headers);
      return true;
    }
    const match = ROUTE.exec(url.pathname);
    const [, repository, kind, digest] = match ?? [];
    const link = repository ? readImageLink(repository, secret) : undefined;
    const ping = url.pathname === "/v2" || url.pathname === "/v2/";
    const password = presentedPassword(request);
    const grant = link?.grant ?? (await passwordGrant(password, secret, upstream.customerGrant));
    if (!grant && !(ping && password === LINK_PASSWORD)) {
      registryError(response, 401, "UNAUTHORIZED", "authentication required", {
        ...headers,
        "www-authenticate": 'Basic realm="SelfBench"',
      });
      return true;
    }
    if (ping) {
      response.writeHead(200, { ...headers, "content-type": "application/json" }).end("{}");
      return true;
    }
    const name = link?.name ?? repository;
    let permitted = false;
    try {
      permitted = !!grant && !!name && !!kind && !!digest && (await permits(grant, name, digest));
    } catch (error) {
      // The granted image's manifests are unreadable upstream; a pull may retry this.
      registryError(response, 502, "UNAVAILABLE", String(error), headers);
      return true;
    }
    if (!name || !kind || !digest || !permitted) {
      const code = kind === "blobs" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN";
      registryError(response, 404, code, "not found", headers);
      return true;
    }
    const upstreamResponse = await get(name, kind, digest, {
      method: request.method,
      redirect: "manual",
    });
    const location = upstreamResponse.headers.get("location");
    if (
      kind === "blobs" &&
      location &&
      upstreamResponse.status >= 300 &&
      upstreamResponse.status < 400
    ) {
      await upstreamResponse.body?.cancel();
      // Upstream download URLs (Artifact Registry, AWS ECR S3, Harbor S3) are one-blob capabilities.
      const target = new URL(location, `${client.scheme}://${client.apiHost}/`);
      if (
        target.protocol === "https:" ||
        (client.scheme === "http" && target.protocol === "http:")
      ) {
        response
          .writeHead(307, { ...headers, location: target.href, "cache-control": "no-store" })
          .end();
        return true;
      }
      registryError(response, 502, "UNAVAILABLE", "unsafe upstream redirect", headers);
      return true;
    }
    if (!upstreamResponse.ok) {
      await upstreamResponse.body?.cancel();
      registryError(
        response,
        502,
        "UNAVAILABLE",
        `upstream HTTP ${upstreamResponse.status}`,
        headers,
      );
      return true;
    }
    const passed: Record<string, string> = { ...headers };
    for (const header of PASSED_HEADERS) {
      const value = upstreamResponse.headers.get(header);
      if (value) passed[header] = value;
    }
    response.writeHead(200, passed);
    if (request.method === "HEAD" || !upstreamResponse.body) {
      response.end();
      return true;
    }
    await pipeline(Readable.fromWeb(upstreamResponse.body as never), response);
    return true;
  };
}

function presentedPassword(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (!header?.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString();
  return decoded.slice(decoded.indexOf(":") + 1);
}

async function passwordGrant(
  password: string | undefined,
  secret: string,
  customerGrant: TaskImageUpstream["customerGrant"],
): Promise<RegistryGrant | undefined> {
  if (password === undefined) return undefined;
  if (isCustomerGrantPassword(password)) return await customerGrant?.(password);
  return readRegistryGrant(password, secret);
}

function registryError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string>,
): void {
  response
    .writeHead(status, { ...headers, "content-type": "application/json" })
    .end(JSON.stringify({ errors: [{ code, message }] }));
}
