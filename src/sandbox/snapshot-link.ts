import { readToken, signToken } from "../lib/signed-token.js";

/** One stored repository snapshot, named by key and pinned to its content. */
export interface SnapshotLink {
  readonly key: string;
  readonly sha256: string;
}

export const SNAPSHOT_LINK_PATH = "/api/snapshots/";

// Scoped so a snapshot link can never pass for a sandbox grant signed with the same secret.
const SCOPE = "snapshot:";

/**
 * A link a remote image build can `ADD` to fetch one snapshot. It is signed with the sandbox
 * secret and never expires, so the Dockerfile text, and with it the provider's layer cache, is
 * the same on every check of the same snapshot. The API trades it for a short-lived signed URL.
 */
export function snapshotLinkUrl(origin: string, link: SnapshotLink, secret: string): string {
  return new URL(
    `${SNAPSHOT_LINK_PATH}${signToken([link.key, link.sha256], secret, SCOPE)}`,
    origin,
  ).href;
}

/** The snapshot a link path names; undefined when it is malformed or forged. */
export function readSnapshotLink(pathname: string, secret: string): SnapshotLink | undefined {
  if (!pathname.startsWith(SNAPSHOT_LINK_PATH)) return undefined;
  const payload = readToken(pathname.slice(SNAPSHOT_LINK_PATH.length), secret, SCOPE);
  if (!Array.isArray(payload)) return undefined;
  const [key, sha256] = payload as unknown[];
  if (typeof key !== "string" || typeof sha256 !== "string") return undefined;
  return { key, sha256 };
}
