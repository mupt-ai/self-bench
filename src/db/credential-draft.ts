import { z } from "zod";
import { MAX_TOTAL_MEMORY_MB } from "../contracts/resources.js";
import { gatewayIds } from "../gateway/registry.js";
import { resourceLimitsSchema } from "../sandbox/resources.js";
import { dariEndpoint } from "./credential-endpoints.js";
import {
  connectableAuths,
  dariLinkGrant,
  endpointHeadersSchema,
  isSandboxKind,
  providerId,
  readBedrockDraft,
  sandboxKinds,
  savedModelsSchema,
} from "./credential-kinds.js";

/** Every kind of credential an org saves: model providers, gateways, endpoints and sandboxes. */
const credentialKinds = [
  "dari",
  // A Dari Link connection: the user's plans (and keys, on one made before keys left Dari Link).
  "dari-link",
  "openai",
  "anthropic",
  "meta",
  "amazon-bedrock",
  ...gatewayIds,
  "custom",
  ...sandboxKinds,
] as const;
/**
 * How many sandboxes use a credential at once. For a sandbox account, those it runs (its plan's
 * limit, or less to leave room for other work); for a model key or sign-in, those whose agent
 * calls it, to stay under the provider's rate limits. Generation and evaluations share the slots.
 */
export const maxSandboxesSchema = z.number().int().min(1).max(1000);

export const credentialSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(credentialKinds),
    auth: z.enum(connectableAuths).default("api-key"),
    value: z.string().min(1).max(24_000),
    tokenId: z.string().max(4096).optional(),
    // Older clients still send an OpenRouter management key: accepted, never stored or read.
    managementKey: z.string().max(4096).optional(),
    teamId: providerId.optional(),
    projectId: providerId.optional(),
    endpoint: z.preprocess((value) => (value === "" ? undefined : value), z.url().optional()),
    maxSandboxes: maxSandboxesSchema.optional(),
    // Image builds a sandbox account runs at once; E2B counts them apart from its sandboxes.
    maxBuilds: maxSandboxesSchema.optional(),
    // Total MiB across active sandboxes on this credential.
    maxTotalMemoryMb: z.number().int().positive().max(MAX_TOTAL_MEMORY_MB).optional(),
    models: savedModelsSchema.optional(),
    headers: endpointHeadersSchema.optional(),
    resourceLimits: resourceLimitsSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const issue = (message: string) => context.addIssue({ code: "custom", message });
    if (value.auth === "dari-link" || value.kind === "dari-link") {
      if (value.auth !== "dari-link" || !dariLinkGrant(value))
        issue("Connect Dari plans with Connect with Dari");
    } else if (value.kind === "amazon-bedrock") {
      if (!readBedrockDraft(value.value))
        issue("Amazon Bedrock needs a region and one way to sign in");
    } else if (/[\r\n\0]/.test(value.value)) issue("API keys must be a single line");
    if ((value.kind === "modal") !== !!value.tokenId) issue("Modal requires a token ID and secret");
    if (
      value.kind === "vercel" ? !value.teamId || !value.projectId : value.teamId || value.projectId
    )
      issue("Vercel requires a team ID and project ID; other providers do not accept them");
    if (value.kind === "custom" && !value.endpoint) issue("Custom providers require an endpoint");
    if (value.kind === "dari" && value.endpoint) {
      try {
        dariEndpoint(value.endpoint);
      } catch (cause) {
        issue(cause instanceof Error ? cause.message : "Invalid Dari router");
      }
    }
    if (value.kind !== "custom" && value.kind !== "dari" && value.endpoint)
      issue("Only custom and Dari providers accept an endpoint");
    if (value.kind !== "custom" && (value.models?.length || value.headers))
      issue("Only custom providers save model IDs and headers");
    if ((value.resourceLimits || value.maxTotalMemoryMb) && !isSandboxKind(value.kind))
      issue("Only sandbox providers save resource limits");
  });
export type CredentialDraft = z.infer<typeof credentialSchema>;

export type CredentialKind = (typeof credentialKinds)[number];
