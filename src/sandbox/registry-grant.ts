import { createHmac, timingSafeEqual } from "node:crypto";
import { readToken, signToken } from "../lib/signed-token.js";

/** The registry username every pull grant is presented with; the grant itself is the password. */
export const REGISTRY_USERNAME = "selfbench";

/**
 * Lets a sandbox provider pull a few task images through the API's registry endpoint and nothing
 * else. Each image is `<name>@sha256:<digest>` inside SelfBench's task image repository. Signed
 * with the sandbox secret, so nothing is stored server-side; it lasts long enough for a provider
 * to pull a large image, and a provider that caches the image never presents it again.
 */
export interface RegistryGrant {
  readonly images: readonly string[];
  readonly expiresAt: number;
}

export const REGISTRY_GRANT_TTL_MS = 3 * 60 * 60 * 1000;

/** `<repository>/<name>@sha256:…` as the `<name>@sha256:…` a grant and the API use. */
export function repositoryImage(repository: string, image: string): string {
  if (!image.startsWith(`${repository}/`) || !image.includes("@sha256:"))
    throw new Error(`${image} is not an image in ${repository}`);
  return image.slice(repository.length + 1);
}

/**
 * The reference a sandbox provider pulls `image` (`<name>@sha256:…`) by through the API's
 * registry endpoint at `origin`, the public URL sandboxes call back to.
 */
export function proxiedImage(origin: string, image: string): string {
  return `${new URL(origin).host}/${image}`;
}

// Scoped so a pull grant can never pass for a sandbox grant or snapshot link signed with the
// same secret.
const SCOPE = "registry:";

export function signRegistryGrant(grant: RegistryGrant, secret: string): string {
  return signToken([grant.images, grant.expiresAt], secret, SCOPE);
}

/** The grant a password carries; undefined when it is malformed, forged, or expired. */
export function readRegistryGrant(
  token: string,
  secret: string,
  now = Date.now(),
): RegistryGrant | undefined {
  const payload = readToken(token, secret, SCOPE);
  if (!Array.isArray(payload)) return undefined;
  const [images, expiresAt] = payload as unknown[];
  if (!Array.isArray(images) || !images.every((image) => typeof image === "string"))
    return undefined;
  if (typeof expiresAt !== "number" || expiresAt <= now) return undefined;
  return { images, expiresAt };
}

/**
 * A link is an image address that carries its own grant, for a provider that keeps one login per
 * registry host (Daytona): every task's login is then the same public one, which opens only the
 * ping, and tasks can be built at once. `link/<root>/<expiry>-<signature>/<name>`, for one image.
 */
// Long enough to be no ordinary text: logs have registry passwords blanked wherever they appear.
export const LINK_PASSWORD = "selfbench-public-image-link";

/** An address stays the same for this long, so a provider reuses what it built from it. */
export const LINK_WINDOW_MS = REGISTRY_GRANT_TTL_MS / 2;

const LINK = /^link\/([0-9a-f]{64})\/([0-9a-z]+)-([0-9a-f]{32})\/(.+)$/;

/** Removes the grant from image addresses in text that is kept or shown. */
export const hideLinks = (text: string) =>
  text.replace(/link\/[0-9a-f]{64}\/[0-9a-z]+-[0-9a-f]{32}/g, "link/…");

function linkSignature(name: string, root: string, expiresAt: number, secret: string): string {
  return createHmac("sha256", secret)
    .update(`registry-link:${JSON.stringify([name, root, expiresAt])}`)
    .digest("hex")
    .slice(0, 32);
}

/** `image` (`<name>@sha256:…`) as an address that needs no grant for longer than the window. */
export function linkedImage(
  origin: string,
  image: string,
  secret: string,
  now = Date.now(),
): string {
  const [name = "", root = ""] = image.split("@sha256:");
  // Good for between one and two windows, so never longer than a password grant.
  const expiresAt = (Math.floor(now / LINK_WINDOW_MS) + 2) * LINK_WINDOW_MS;
  const token = `${expiresAt.toString(36)}-${linkSignature(name, root, expiresAt, secret)}`;
  return proxiedImage(origin, `link/${root}/${token}/${name}@sha256:${root}`);
}

/** The image a link's repository grants; undefined when it is no link, forged, or expired. */
export function readImageLink(
  repository: string,
  secret: string,
  now = Date.now(),
): { name: string; grant: RegistryGrant } | undefined {
  const [, root = "", expiry = "", signature = "", name = ""] = LINK.exec(repository) ?? [];
  const expiresAt = Number.parseInt(expiry, 36);
  if (!name || !(expiresAt > now)) return undefined;
  const expected = Buffer.from(linkSignature(name, root, expiresAt, secret));
  if (!timingSafeEqual(Buffer.from(signature), expected)) return undefined;
  return { name, grant: { images: [`${name}@sha256:${root}`], expiresAt } };
}
