import { z } from "zod";
import { connectableAuths, credentialAuths } from "../contracts/evaluation.js";
import { modelIdPattern } from "../contracts/models.js";
import { readDariLinkSecret } from "../gateway/dari-link/connection.js";

export { connectableAuths, credentialAuths };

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

/** How a model API key is named without opening it (verifyKey's `last4` and `fingerprint`). */
export interface KeyName {
  last4: string;
  fingerprint: string;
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

/**
 * An Amazon Bedrock credential as the API takes it, in its `value` as JSON: an AWS region and one
 * of a Bedrock API key, an IAM access key pair, or the ARN of a role SelfBench assumes with the
 * org's external ID. SelfBench sets that ID as it saves the role, over any the draft gave
 * (model-keys.ts).
 */
const bedrockDraftSchema = z.union([
  z.object({ region: z.string(), apiKey: z.string() }).strict(),
  z
    .object({
      region: z.string(),
      accessKeyId: z.string(),
      secretAccessKey: z.string(),
      sessionToken: z.string().optional(),
    })
    .strict(),
  z.object({ region: z.string(), roleArn: z.string(), externalId: z.string().optional() }).strict(),
]);
export type BedrockDraft = z.infer<typeof bedrockDraftSchema>;

/** A Bedrock credential's value as its draft gave it; undefined when it is not one. */
export function readBedrockDraft(value: string): BedrockDraft | undefined {
  try {
    const parsed = bedrockDraftSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
