import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signs `value` as `<base64url JSON>.<base64url HMAC-SHA256>` with `secret`, so nothing is stored
 * server-side. A `scope` is mixed into the signature only, so a token signed for one purpose can
 * never pass for another purpose's token signed with the same secret.
 */
export function signToken(value: unknown, secret: string, scope = ""): string {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${signature(payload, secret, scope)}`;
}

/**
 * The JSON a token carries; undefined when it is malformed or was not signed with `secret` for
 * `scope`. The caller checks the value's shape and any expiry.
 */
export function readToken(token: string, secret: string, scope = ""): unknown {
  const [payload, mac, ...rest] = token.split(".");
  if (!payload || !mac || rest.length > 0) return undefined;
  const expected = Buffer.from(signature(payload, secret, scope));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return undefined;
  }
}

function signature(payload: string, secret: string, scope: string): string {
  return createHmac("sha256", secret).update(`${scope}${payload}`).digest("base64url");
}
