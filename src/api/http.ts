import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { z } from "zod";
import { IMPORT_ROUTE } from "../contracts/harbor-registry.js";
import { HttpError } from "../lib/http-error.js";
import { projectRoot } from "../lib/project-paths.js";
import { reportError } from "../lib/telemetry/sentry.js";
import { bearerToken, errorMessage } from "../lib/util.js";
import { type Encoding, encodingFor } from "./tagged.js";

export async function readBody(
  request: IncomingMessage,
  limit = 10 * 1024 * 1024,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += value.byteLength;
    if (size > limit) throw new RequestBodyTooLargeError(limit);
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function authorized(request: IncomingMessage, token: string | undefined): boolean {
  return !token || bearerMatches(request, token);
}

/** True only when a token is configured and the request presents exactly that token. */
export function bearerMatches(request: IncomingMessage, token: string): boolean {
  const supplied = bearerToken(request.headers.authorization);
  if (!supplied) return false;
  const expectedBuffer = Buffer.from(token);
  const suppliedBuffer = Buffer.from(supplied);
  return (
    expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer)
  );
}

/** The site's icons, at the root where browsers and search engines look for them. */
const ICONS = new Set(["/dari-logo.svg", "/favicon.ico", "/icon-192.png", "/apple-touch-icon.png"]);

/** Paths of the built review app that are served without authentication. */
export function isReviewAssetPath(pathname: string): boolean {
  return pathname === "/" || ICONS.has(pathname) || pathname.startsWith("/assets/");
}

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);
/** Compressed hashed assets, by path and encoding: each one's bytes never change. */
const compressedAssets = new Map<string, Promise<Buffer>>();

/** The app's host has no CDN or load balancer compression, so its scripts are compressed here. */
function compressedAsset(path: string, encoding: Encoding, file: Buffer): Promise<Buffer> {
  const key = `${path}:${encoding}`;
  let bytes = compressedAssets.get(key);
  if (!bytes) {
    bytes =
      encoding === "br"
        ? brotli(file, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
        : gzipped(file, { level: 9 });
    compressedAssets.set(key, bytes);
    // A failure is not kept: the next request tries again.
    bytes.catch(() => compressedAssets.delete(key));
  }
  return bytes;
}

/** Serves a built file of the app; `head` is added to the page shell's head (telemetry config). */
export async function sendReviewAsset(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  head = "",
): Promise<void> {
  const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
  const root = resolve(projectRoot(import.meta.url), "dist/review");
  const path = resolve(root, relativePath);
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    sendJson(response, 400, { error: "invalid asset path" });
    return;
  }
  try {
    const file = await readFile(path);
    // Only the hashed text files under /assets/: fixed bytes, and worth compressing.
    const compressible = pathname.startsWith("/assets/") && /\.(js|css|svg)$/.test(path);
    const encoding = compressible ? encodingFor(request.headers["accept-encoding"]) : undefined;
    let body: Buffer =
      head && relativePath === "index.html"
        ? Buffer.from(file.toString("utf8").replace("</head>", `  ${head}\n  </head>`))
        : file;
    if (encoding) body = await compressedAsset(path, encoding, file);
    response.writeHead(200, {
      "content-type": contentType(path),
      "content-length": body.byteLength,
      ...(compressible ? { vary: "Accept-Encoding" } : {}),
      ...(encoding ? { "content-encoding": encoding } : {}),
      // Only files under /assets/ carry a content hash in their name.
      "cache-control": pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  } catch {
    sendJson(response, 404, { error: "asset not found" });
  }
}

export const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Text written between HTML tags. */
export const escapeText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The client hung up mid-request or mid-response: nothing on the server failed. */
export function clientWentAway(error: unknown, responseStarted = false): boolean {
  if (error instanceof Error && error.message === "aborted") return true;
  if (!responseStarted) return false;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET" || code === "EPIPE";
}

/**
 * For a request handler that threw after it began its response: reports the error, unless the
 * client just hung up, and cuts the response off, since it can no longer carry an error. False
 * when nothing was sent yet, so the caller answers with the error instead.
 */
export function abortStartedResponse(response: ServerResponse, error: unknown): boolean {
  if (!response.headersSent) return false;
  if (!clientWentAway(error, true)) reportError(error);
  response.destroy(error instanceof Error ? error : new Error(String(error)));
  return true;
}

export function sendApiError(response: ServerResponse, error: unknown): void {
  const status = apiErrorStatus(error);
  if (status === 500) {
    console.error(error);
    if (!clientWentAway(error)) reportError(error);
  }
  sendJson(response, status, {
    error: status === 500 ? "internal server error" : errorMessage(error),
  });
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

class RequestBodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body exceeds ${limit} bytes`);
  }
}

function apiErrorStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof RequestBodyTooLargeError) return 413;
  if (error instanceof Error && error.name === "RunNotFoundError") return 404;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400;
  return 500;
}

export function contentType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * Whether a state-changing request may proceed. Browser sessions are cookie-authenticated, so a
 * cross-site page could trigger them: they must come from the site's own origin, and any body must
 * be JSON (a plain form post cannot be). An API key cannot be attached by another site, so
 * key-authenticated requests are trusted as they are.
 */
export function trustedMutation(
  request: IncomingMessage,
  publicUrl: string,
  user: { readonly apiKey?: unknown },
): boolean {
  if (user.apiKey) return true;
  if (request.headers.origin !== new URL(publicUrl).origin) return false;
  if (
    request.headers["content-type"] === "application/gzip" &&
    ((request.method === "POST" && IMPORT_ROUTE.test(request.url ?? "")) ||
      (request.method === "PUT" &&
        /^\/api\/orgs\/[^/?]+\/(?:benchmarks|repos)\/[^/?]+\/[^/?]+\/tasks\/[^?]+(?:\?dropResults=true)?$/.test(
          request.url ?? "",
        )))
  )
    return true;
  const hasBody =
    Number(request.headers["content-length"] ?? 0) > 0 ||
    request.headers["transfer-encoding"] !== undefined;
  return !hasBody || (request.headers["content-type"]?.startsWith("application/json") ?? false);
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Enforces same-origin JSON on state-changing site requests authenticated by a browser cookie.
 * Sends 403 and returns false when refused.
 */
export function requireTrustedMutation(
  request: IncomingMessage,
  response: ServerResponse,
  publicUrl: string,
  user: { readonly apiKey?: unknown },
): boolean {
  if (SAFE_HTTP_METHODS.has(request.method ?? "GET")) return true;
  if (trustedMutation(request, publicUrl, user)) return true;
  sendJson(response, 403, { error: "Same-origin JSON request required" });
  return false;
}

/**
 * Repository and benchmark paths belong to the SPA even when names or IDs contain dots.
 * API/auth routes, the task image registry (`/v2`), and static assets keep their own handlers.
 */
export function isSitePage(pathname: string): boolean {
  if (/^\/(v1|v2|api|auth|assets)(\/|$)/.test(pathname)) return false;
  if (/^\/(repos|code-review|docs-checks|benchmarks|public)\/[^/]+\/[^/]+(?:\/|$)/.test(pathname))
    return true;
  if (/^\/custom\/[^/]+(?:\/|$)/.test(pathname)) return true;
  // Release pages end at the repository's or benchmark's name: /releases/{repos,public,custom}/...
  if (/^\/releases\/(repos|public)\/[^/]+\/[^/]+(?:\/|$)/.test(pathname)) return true;
  if (/^\/releases\/custom\/[^/]+(?:\/|$)/.test(pathname)) return true;
  const last = pathname.split("/").pop() ?? "";
  return !last.includes(".");
}
