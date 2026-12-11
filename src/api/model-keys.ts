import { HttpError as GatewayHttpError } from "@mupt-ai/dari-gateway/http/errors";
import {
  type BedrockKey,
  KEY_PROVIDERS,
  type KeyProvider,
  verifyKey,
} from "@mupt-ai/dari-gateway/keys";
import type { CredentialDraft } from "../db/credential-draft.js";
import { type BedrockDraft, type KeyName, readBedrockDraft } from "../db/credential-kinds.js";
import { BadRequestError, HttpError } from "../lib/http-error.js";

/** Credential kinds SelfBench runs models on with an API key: the Model API Keys section's. */
const KEY_KINDS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "meta",
  "openrouter",
  "vercel-ai-gateway",
  "amazon-bedrock",
] satisfies CredentialDraft["kind"][]);

/**
 * The model API key providers SelfBench offers: @mupt-ai/dari-gateway's, which say what each key
 * looks like, that SelfBench runs models on.
 */
export const keyProviders: readonly KeyProvider[] = KEY_PROVIDERS.filter((provider) =>
  KEY_KINDS.has(provider.id),
);

/**
 * The external ID SelfBench assumes an org's Bedrock roles with, which the role's trust policy
 * requires. Each org has its own, and no org picks it, so no org can have SelfBench assume another
 * org's role (AWS's confused deputy). It is not a secret.
 */
export function bedrockExternalId(orgId: number): string {
  return `selfbench-${orgId}`;
}

/**
 * Whether this deployment can assume Bedrock roles: with AWS keys of its own for that, or its
 * machine's AWS identity, as @mupt-ai/dari-gateway reads them.
 */
export function bedrockRolesAllowed(env: NodeJS.ProcessEnv): boolean {
  return (
    !!env.DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID?.trim() ||
    env.DARI_GATEWAY_AWS_AMBIENT_AUTH?.trim() === "true"
  );
}

function bedrockKey(draft: BedrockDraft, orgId: number): BedrockKey {
  const { region } = draft;
  if ("apiKey" in draft) return { region, apiKey: draft.apiKey };
  if ("roleArn" in draft)
    return { region, roleArn: draft.roleArn, externalId: bedrockExternalId(orgId) };
  const { accessKeyId, secretAccessKey, sessionToken } = draft;
  return { region, accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/**
 * A model API key checked as it is saved: by its shape, then by one free request to its provider,
 * straight from SelfBench and never through Dari. A key the provider refuses, or that cannot be
 * one, is refused with the provider's reason; one the provider gave no answer on (an outage)
 * passes. Returns the draft to save, a Bedrock role with the org's external ID, and how the key is
 * shown. Any other credential passes as it is.
 */
export async function verifiedKey(
  draft: CredentialDraft,
  orgId: number,
  env: NodeJS.ProcessEnv,
  options: Parameters<typeof verifyKey>[2] = {},
): Promise<{ draft: CredentialDraft; named?: KeyName }> {
  if (!KEY_KINDS.has(draft.kind) || draft.auth !== "api-key") return { draft };
  const bedrock = draft.kind === "amazon-bedrock" ? readBedrockDraft(draft.value) : undefined;
  if (bedrock && "roleArn" in bedrock && !bedrockRolesAllowed(env))
    throw new BadRequestError("This deployment cannot assume AWS roles; use a key instead");
  const key = bedrock ? bedrockKey(bedrock, orgId) : draft.value;
  let checked: Awaited<ReturnType<typeof verifyKey>>;
  try {
    checked = await verifyKey(draft.kind, key, options);
  } catch (error) {
    // Only assuming a role throws one: the deployment's own AWS credentials are its operator's.
    if (bedrock && "roleArn" in bedrock && error instanceof GatewayHttpError)
      throw new HttpError(503, "This deployment cannot assume AWS roles right now");
    throw error;
  }
  if (!checked.ok) throw new BadRequestError(checked.message);
  return {
    draft: bedrock ? { ...draft, value: JSON.stringify(key) } : draft,
    named: { last4: checked.last4, fingerprint: checked.fingerprint },
  };
}
