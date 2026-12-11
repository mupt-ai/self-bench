import type { ResolvedRouter } from "@mupt-ai/dari-gateway";
import { HttpError } from "@mupt-ai/dari-gateway/http/errors";
import { type BedrockKey, bedrockAuth } from "@mupt-ai/dari-gateway/keys";
import type { AwsProviderAuth } from "@mupt-ai/dari-gateway/types";
import type { SelfBenchGatewayDeps } from "./platform.js";
import type { TrialKey } from "./trial-key.js";

/** How the gateway signs Amazon Bedrock calls with a credential's sealed key (BedrockKey JSON). */
export function bedrockCredentialAuth(value: string | undefined) {
  try {
    return bedrockAuth(JSON.parse(value ?? "") as BedrockKey);
  } catch {
    throw new HttpError(
      401,
      "The trial's Amazon Bedrock credential is unavailable.",
      "invalid_api_key",
    );
  }
}

/**
 * The AWS identity a key's Bedrock calls are signed with, for a Bedrock credential saved with
 * access keys or a role: the router's `provider_auth`, which the gateway signs each call with (or
 * assumes the role for). A Bedrock API key is a bearer, resolved per model like any other key.
 * The router holds one identity per provider, so a key's Bedrock models share one.
 */
export async function bedrockProviderAuth(
  deps: SelfBenchGatewayDeps,
  key: TrialKey,
): Promise<Pick<ResolvedRouter, "provider_auth">> {
  const ids = [key.credentialId, key.subagent?.credentialId, key.judge?.credentialId];
  const auths = new Map<string, AwsProviderAuth>();
  for (const id of new Set(ids)) {
    if (!id || (await deps.credentials.find(key.orgId, id))?.kind !== "amazon-bedrock") continue;
    const auth = bedrockCredentialAuth((await deps.credentials.secret(key.orgId, id))?.value);
    if ("type" in auth) auths.set(id, auth);
  }
  if (auths.size > 1)
    throw new HttpError(
      400,
      "A trial's Amazon Bedrock models must share one credential.",
      "invalid_request_error",
    );
  const [auth] = auths.values();
  return auth ? { provider_auth: { "amazon-bedrock": auth } } : {};
}
