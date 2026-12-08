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
