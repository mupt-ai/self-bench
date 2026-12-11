import { z } from "zod";
import { modelIdPattern } from "../contracts/models.js";
import { readDariLinkSecret } from "../gateway/dari-link/connection.js";

/**
 * An API key (a model provider's or gateway's, a sandbox's, or a custom endpoint's), which
 * SelfBench seals and uses itself, never through Dari Link; or a Dari Link grant: the user's
 * subscriptions, connected to Dari, which SelfBench may use until the user revokes it
 * (gateway/dari-link). Connect with Dari is the only way to connect a plan.
 */
export const connectableAuths = ["api-key", "dari-link"] as const;

/**
 * Every auth a credential row or a past run may record: also the provider sign-ins (Codex's
 * ChatGPT, Claude Code's Claude, Muse Code's Meta) SelfBench took before Connect with Dari, which
 * results and cost accounting still read. Nothing creates or runs them any more.
 */
export const credentialAuths = [
  ...connectableAuths,
  "codex-login",
  "claude-login",
  "muse-login",
] as const;

/** A Dari Link grant as Connect with Dari saves it: one credential, holding the grant's tokens. */
export function dariLinkGrant(draft: { kind: string; value: string }): boolean {
  return draft.kind === "dari-link" && !!readDariLinkSecret(draft.value);
}

/** A Vercel team or project ID. */
export const providerId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_-]+$/);

export const sandboxKinds = ["e2b", "modal", "daytona", "vercel"] as const;

export const isSandboxKind = (kind: string): kind is (typeof sandboxKinds)[number] =>
  (sandboxKinds as readonly string[]).includes(kind);

export interface CredentialSecret {
  value: string;
  tokenId?: string;
  teamId?: string;
  projectId?: string;
  /** A custom endpoint's own headers, sealed with its key: they may carry a second secret. */
  headers?: Record<string, string>;
}

/** Headers SelfBench or the HTTP client sets on every call, which an endpoint's own never replace. */
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "host",
  "content-length",
  "content-type",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "upgrade",
]);

/**
 * Headers a custom endpoint is called with besides its key, such as a LiteLLM proxy's tags or the
 * key a gateway in front of it asks for: at most 20, each name an HTTP token and each value one
 * line. Names are kept lowercase, as HTTP compares them.
 */
export const endpointHeadersSchema = z
  .record(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/,
        "Header names are HTTP tokens, like x-litellm-tags",
      )
      .refine((name) => !RESERVED_HEADERS.has(name), "SelfBench sets this header itself"),
    z
      .string()
      .trim()
      .min(1, "Header values cannot be empty")
      .max(4096)
      .regex(/^[^\r\n\0]*$/, "Header values must be a single line"),
  )
  .refine((headers) => Object.keys(headers).length <= 20, "At most 20 headers")
  .transform((headers) => (Object.keys(headers).length ? headers : undefined));

/**
 * A custom endpoint's saved model IDs (`shift-1`, `switchyard`), so the Run page offers each with
 * its credential instead of a typed ID. Trimmed, blank and repeated entries dropped, at most 20.
 */
export const savedModelsSchema = z
  .array(z.string().trim())
  .max(20)
  .transform((models) => [...new Set(models.filter(Boolean))])
  .pipe(z.array(z.string().regex(modelIdPattern, "Model IDs use letters, numbers and . _ : / -")));
