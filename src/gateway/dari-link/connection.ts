// What a Dari connection serves, shared with the web app, so no Node imports.
import type { LinkGrant, LinkPlan } from "@mupt-ai/dari-gateway/link/client";
import type { LinkConnectionSecret as DariLinkSecret } from "@mupt-ai/dari-gateway/link/connection";
import { linkModels } from "@mupt-ai/dari-gateway/link/models";
import { z } from "zod";

export {
  linkModelId as dariModelId,
  linkRequestName as dariRequestName,
} from "@mupt-ai/dari-gateway/link/models";

/** Dari's kind for an API key on a grant. */
export const DARI_API_KEY = "api_key";

const model = z.object({ id: z.string() }).loose();
const secretSchema = z
  .object({
    issuer: z
      .object({ gatewayUrl: z.string(), clientId: z.string(), selfHosted: z.boolean() })
      .optional(),
    refreshToken: z.string().startsWith("dlk_rt_"),
    grant: z
      .object({
        grantId: z.string().min(1),
        plans: z.array(z.object({ kind: z.string(), models: z.array(model) }).loose()),
        models: z.array(model),
      })
      .loose(),
    credentials: z.string().startsWith("dcr_").optional(),
  })
  .strict();

type StoredLink = DariLinkSecret & Pick<z.infer<typeof secretSchema>, "issuer">;

export function readDariLinkSecret(value: string): StoredLink | undefined {
  try {
    const parsed = secretSchema.safeParse(JSON.parse(value));
    return parsed.success ? (parsed.data as unknown as StoredLink) : undefined;
  } catch {
    return undefined;
  }
}

/** Older grants remain readable for replacement and revocation, never inference. */
export function isCloudLink(secret: DariLinkSecret): boolean {
  return !secret.credentials && secret.grant.plans.every((plan) => plan.kept_by === "dari");
}

/** What a sealed Dari connection serves: the Run page offers these. */
export function linkModelsOf(value: string | undefined): DariLinkModels | undefined {
  const secret = value ? readDariLinkSecret(value) : undefined;
  return secret && isCloudLink(secret) ? grantModels(secret.grant) : undefined;
}

/**
 * The one harness a plan that serves only its vendor's own coding agent runs on: Claude Code for a
 * Claude plan, Muse Code for a Muse plan.
 */
export type DariLinkOnly = "claude-code" | "muse-code";
const clientHarness: Readonly<Record<string, DariLinkOnly>> = {
  claude_code: "claude-code",
  muse_code: "muse-code",
};
/**
 * What one Dari connection lets SelfBench run. `models` are Dari's model ids
 * (`anthropic/claude-sonnet-5-5`, `opencode-go/glm-5.3`); `only` names the one harness a model
 * runs on when only a Claude or Muse plan serves it. `prefixes` are a gateway key's (`openrouter/`):
 * any of that gateway's models.
 */
export interface DariLinkModels {
  readonly models: readonly {
    readonly id: string;
    readonly name?: string;
    readonly only?: DariLinkOnly;
  }[];
  readonly prefixes: readonly string[];
  /** What the user shared, as Dari names it: `Claude`, `ChatGPT`, `OpenRouter API Key`. */
  readonly plans?: readonly string[];
}

/** Translate Link client restrictions into SelfBench harness names. */
function grantModels(grant: Pick<LinkGrant, "plans" | "models">): DariLinkModels {
  const { models, prefixes } = linkModels(grant);
  return {
    models: models.map(({ id, name, client }) => {
      const only = clientHarness[client ?? ""];
      return { id, ...(name ? { name } : {}), ...(only ? { only } : {}) };
    }),
    prefixes,
    plans: [
      ...new Set(
        grant.plans.map((plan) =>
          plan.kind === DARI_API_KEY ? plan.plan || plan.title : plan.title || plan.kind,
        ),
      ),
    ],
  };
}

/**
 * Whether a connection serves Dari's model `id`, and the one harness it runs on if only a Claude or
 * Muse plan serves it: by name, or as a model of a gateway it holds a key for.
 */
export function linkedModel(
  models: DariLinkModels | undefined,
  id: string,
): { only?: DariLinkOnly } | undefined {
  const named = models?.models.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (named) return named.only ? { only: named.only } : {};
  return models?.prefixes.some((prefix) => id.startsWith(prefix) && id.length > prefix.length)
    ? {}
    : undefined;
}

/** What `DariLink.open` needs in the browser: nothing secret. */
export interface DariLinkBrowserConfig {
  readonly selfHosted?: boolean;
  readonly gatewayUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
}

/** Older gateways omit spend limits and may report user_limit as the state. */
type DariKeyLimit = Partial<
  Pick<LinkPlan, "spent_usd" | "monthly_limit_usd" | "limit_resets_at">
> & {
  readonly state: LinkPlan["state"] | "user_limit";
};

/** A connection's plans as Dari reports them now: each one's state and usage windows. */
export type DariLinkStatus =
  | {
      readonly manageUrl: string;
      readonly plans: readonly (Pick<
        LinkPlan,
        "id" | "kind" | "title" | "plan" | "account_email" | "available_at" | "usage"
      > &
        Partial<Pick<LinkPlan, "kept_by" | "device" | "reason">> &
        DariKeyLimit)[];
    }
  | { readonly error: string; readonly unlinked: boolean };
