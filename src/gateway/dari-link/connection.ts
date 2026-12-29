// A Dari connection as the server reads it. `@mupt-ai/dari-link` is a server SDK, so the web app
// imports only types from here; what it runs is in models.ts.

import type { LinkConnectionSecret as DariLinkSecret } from "@mupt-ai/dari-link";
import { linkModels } from "@mupt-ai/dari-link";
import type { LinkGrant, LinkPlan } from "@mupt-ai/dari-link/client";
import { z } from "zod";
import type { DariLinkModels, DariLinkOnly } from "./models.js";

export {
  linkModelId as dariModelId,
  linkRequestName as dariRequestName,
} from "@mupt-ai/dari-link";

/** Dari's kind for an API key on a grant. */
export const DARI_API_KEY = "api_key";

const model = z.object({ id: z.string() }).loose();
const secretSchema = z
  .object({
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

export function readDariLinkSecret(value: string): DariLinkSecret | undefined {
  try {
    const parsed = secretSchema.safeParse(JSON.parse(value));
    return parsed.success ? (parsed.data as unknown as DariLinkSecret) : undefined;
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

const clientHarness: Readonly<Record<string, DariLinkOnly>> = {
  claude_code: "claude-code",
  muse_code: "muse-code",
};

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
