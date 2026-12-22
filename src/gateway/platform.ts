import { HttpError, type StrictGatewayOptions } from "@mupt-ai/dari-gateway";
import type { RequestSummary } from "@mupt-ai/dari-gateway/platform";
import { dariEndpoint } from "../db/credential-endpoints.js";
import type { CredentialInfo, CredentialSecret } from "../db/credentials.js";
import type { DariLinkGrants } from "./dari-link/link.js";
import { judgeCredential, readTrialKey, solverCredential, type TrialKey } from "./trial-key.js";

export { withManagedModel } from "./managed-model.js";

/** One model call the gateway served for a trial, with what it cost. */
export interface GatewayUsage {
  /** From the signed grant, never user-supplied request tags. */
  readonly docsModel?: string;
  readonly requestId: string;
  readonly orgId: number;
  readonly credentialId: string;
  readonly model: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly status: RequestSummary["status"];
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly costUsd: number | null;
  readonly costSource: RequestSummary["cost_source"];
}

export interface SelfBenchGatewayDeps
  extends Pick<StrictGatewayOptions<TrialKey>, "modelConfig" | "modelPrice" | "servedModelCost"> {
  readonly secret: string;
  readonly subscription?: (key: TrialKey, request: Request) => Promise<Response>;
  readonly credentials: {
    find(
      orgId: number,
      id: string,
    ): Promise<Pick<CredentialInfo, "id" | "kind" | "auth" | "endpoint"> | undefined>;
    secret(
      orgId: number,
      id: string,
    ): Promise<Pick<CredentialSecret, "value" | "headers"> | undefined>;
  };
  /**
   * A custom credential's endpoint, once it is checked to be one the operator allows the API to
   * call (validateEndpoint); throws when it is not.
   */
  readonly endpoint: (endpoint: string) => string;
  /**
   * Dari connections as SelfBench's Dari Link app calls them, which forwards a judge's calls on a
   * Dari connection to the user's Dari (dari-link/judge.ts). Undefined refuses them.
   */
  readonly dariLink?: DariLinkGrants | undefined;
  /**
   * Checks hard spend caps before forwarding a call; returns a refusal message when exhausted.
   */
  readonly checkSpendCap?: (key: TrialKey) => Promise<string | undefined>;
  /** Must not throw: the gateway calls it after the response is sent. */
  readonly recordUsage: (usage: GatewayUsage) => void;
  readonly captureError: (error: unknown) => void;
}

/** Only signed trial keys grant models. Endpoint approval and attribution stay in SelfBench. */
export function selfBenchOptions(deps: SelfBenchGatewayDeps): StrictGatewayOptions<TrialKey> {
  return {
    routerId: "selfbench",
    ...(deps.modelConfig && { modelConfig: deps.modelConfig }),
    ...(deps.modelPrice && { modelPrice: deps.modelPrice }),
    ...(deps.servedModelCost && { servedModelCost: deps.servedModelCost }),
    resolveGrant({ token }) {
      const key = readTrialKey(token, deps.secret);
      if (!key || key.subscription || key.judge?.subscription)
        throw new HttpError(401, "Invalid or expired SelfBench gateway key.", "invalid_api_key");
      const { model, credentialId, thinking, api, endpointEffort, subagent, judge } = key;
      return {
        context: key,
        organizationId: String(key.orgId),
        models:
          model && credentialId
            ? [
                {
                  model,
                  credentialId,
                  thinking,
                  ...(api && { api, adaptiveThinking: api === "anthropic-messages" }),
                  ...(endpointEffort && { endpointEffort }),
                },
                ...(subagent ? [subagent] : []),
              ]
            : [],
        ...(judge && { provider: judge }),
      };
    },
    async credential({ orgId }, id) {
      const [info, secret] = await Promise.all([
        deps.credentials.find(orgId, id),
        deps.credentials.secret(orgId, id),
      ]);
      const unavailable = () =>
        new HttpError(401, "The trial's credential is unavailable.", "invalid_api_key");
      if (info?.auth !== "api-key" || !secret?.value) throw unavailable();
      const { kind, endpoint } = info;
      const apiKey = secret.value;
      if (kind === "amazon-bedrock") {
        try {
          return { kind, key: JSON.parse(apiKey) };
        } catch {
          throw unavailable();
        }
      }
      if (kind === "dari") return { kind, apiKey, baseUrl: dariEndpoint(endpoint ?? undefined) };
      if (!endpoint) {
        if (kind === "custom") throw unavailable();
        return { kind: "direct", apiKey };
      }
      try {
        const baseUrl = deps.endpoint(endpoint);
        return kind === "custom"
          ? { kind, apiKey, baseUrl, ...(secret.headers && { headers: secret.headers }) }
          : { kind: "direct", apiKey, baseUrl };
      } catch {
        throw new HttpError(
          403,
          "The credential's endpoint is not one this deployment allows.",
          "endpoint_not_allowed",
        );
      }
    },
    onUsage(key, { summary, tags }) {
      const model = summary.selected_model ?? key.model ?? "";
      const solver = solverCredential(key, model);
      const credentialId = solver ?? judgeCredential(key, model);
      if (!credentialId) return;
      // Which of the key's models a call is on is the gateway's to say, never a header's.
      const requestTags = { ...tags };
      delete requestTags.judge;
      delete requestTags.subagent;
      deps.recordUsage({
        ...(key.tags.docsModel && { docsModel: key.tags.docsModel }),
        requestId: summary.request_id,
        orgId: key.orgId,
        credentialId,
        model,
        // The key's tags win: a header can add labels but never reattribute spend.
        tags: {
          ...requestTags,
          ...key.tags,
          ...(solver ? {} : { judge: "true" }),
          ...(key.subagent?.model === model ? { subagent: "true" } : {}),
        },
        status: summary.status,
        inputTokens: summary.input_tokens,
        outputTokens: summary.output_tokens,
        cacheReadTokens: summary.cache_read_tokens,
        cacheWriteTokens: summary.cache_write_tokens,
        costUsd: summary.total_cost_usd,
        costSource: summary.cost_source,
      });
    },
    onError(error, context) {
      if (
        context &&
        (context.status < 500 ||
          (error instanceof HttpError && error.code === "provider_credential_rejected"))
      )
        return;
      deps.captureError(error);
    },
  };
}
