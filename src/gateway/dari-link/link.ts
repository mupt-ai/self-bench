import { LinkError, type LinkKeep } from "@mupt-ai/dari-gateway/link/client";
import { type LinkConnectionStore, linkConnection } from "@mupt-ai/dari-gateway/link/connection";
import type { TokenUsage } from "../../contracts/evaluation.js";
import type { Vault } from "../../db/vault.js";
import type { GatewayConnection } from "../connection.js";
import type { GatewayUsage } from "../platform.js";
import { dariModelId, readDariLinkSecret } from "./connection.js";

// Keep sign-ins here by default so unattended runs don't depend on the user's device.
const KEEPS: readonly LinkKeep[] = ["app", "dari", "device"];

/** Dari Link's redirect URI, reached only when the popup lost its opener (credentials.ts). */
export const DARI_LINK_CALLBACK_PATH = "/api/dari-link/callback";

export type DariLinkApp = Parameters<typeof linkConnection>[0] & {
  readonly redirectUri?: string;
  readonly keep?: readonly LinkKeep[];
};

export function dariLinkApp(env: NodeJS.ProcessEnv): DariLinkApp | undefined {
  const gatewayUrl = env.SELFBENCH_DARI_LINK_URL?.trim().replace(/\/+$/, "");
  const clientId = env.SELFBENCH_DARI_LINK_CLIENT_ID?.trim();
  const clientSecret = env.SELFBENCH_DARI_LINK_CLIENT_SECRET?.trim();
  if (!gatewayUrl || !clientId || !clientSecret) return undefined;
  const publicUrl = env.SELFBENCH_PUBLIC_URL?.trim();
  const redirectUri =
    env.SELFBENCH_DARI_LINK_REDIRECT_URI?.trim() ||
    (publicUrl ? new URL(DARI_LINK_CALLBACK_PATH, publicUrl).toString() : undefined);
  const keep = dariLinkKeep(env.SELFBENCH_DARI_LINK_KEEP);
  return {
    gatewayUrl,
    clientId,
    clientSecret,
    ...(redirectUri ? { redirectUri } : {}),
    ...(keep?.length ? { keep } : {}),
  };
}

const warned = new Set<string>();
/** `SELFBENCH_DARI_LINK_KEEP`'s modes, in order; one it does not know is left out, with a warning. */
function dariLinkKeep(setting: string | undefined): LinkKeep[] | undefined {
  const modes = setting?.split(",").map((mode) => mode.trim().toLowerCase()) ?? [];
  const unknown = modes.filter((mode) => mode && !KEEPS.includes(mode as LinkKeep));
  if (unknown.length && setting && !warned.has(setting)) {
    warned.add(setting);
    console.warn(
      `SELFBENCH_DARI_LINK_KEEP ignores ${unknown.join(", ")}: modes are ${KEEPS.join(", ")}.`,
    );
  }
  const keep = modes.filter((mode): mode is LinkKeep => KEEPS.includes(mode as LinkKeep));
  return keep.length ? keep : undefined;
}

/**
 * The Dari tag an LLM judge's calls carry for their trial (judge.ts): never `trial`, which the
 * trial's own calls on the same connection carry and are read back by.
 */
export const DARI_JUDGE_TAG = "judge-trial";

/** Bind the SDK to SelfBench's encrypted credential and row lock. */
export type DariLinkGrants = (
  orgId: number,
  credentialId: string,
) => ReturnType<typeof linkConnection>;
type Credentials = Pick<Vault["credentials"], "secret" | "renew">;

/** Both approvals and refreshes must apply to the latest encrypted row. */
export function linkStore(
  credentials: Credentials,
  orgId: number,
  id: string,
): LinkConnectionStore {
  return {
    async load() {
      const value = (await credentials.secret(orgId, id))?.value;
      return value ? readDariLinkSecret(value) : undefined;
    },
    async update(change) {
      const updated = await credentials.renew(orgId, id, (value) => {
        const current = value ? readDariLinkSecret(value) : undefined;
        if (current) return JSON.stringify(change(current));
      });
      if (!updated) throw new LinkError("not_linked", "The Dari connection is gone", 401);
    },
  };
}

export function dariLinkGrants(
  credentials: Credentials,
  app: DariLinkApp | undefined,
): DariLinkGrants {
  return async (orgId, id) => {
    if (!app) throw new LinkError("not_configured", "Dari Link is not configured here", 503);
    return linkConnection(app, linkStore(credentials, orgId, id));
  };
}

/** Dari's refusal as a sentence for the run's error, or undefined when it may pass on retry. */
export function dariRefusal(error: unknown): string | undefined {
  if (!(error instanceof LinkError)) return undefined;
  if (error.code === "not_configured") return "Dari Link is not configured on this worker.";
  if (error.unlinked)
    return "This Dari connection was revoked or expired. Connect again under Credentials.";
  return error.status === 400 || error.status === 403
    ? `Dari refused this model: ${error.message}`
    : undefined;
}

/**
 * A trial's connection to the user's Dari gateway: a child token for its model alone, at its pinned
 * level, tagged with its run and trial, for up to twelve hours. The grant's own token never leaves
 * SelfBench.
 */
export async function dariLinkConnection(
  grants: DariLinkGrants,
  trial: {
    orgId: number;
    credentialId: string;
    /** Dari's model id, `provider/model`. */
    model: string;
    thinking?: string;
    tags: Readonly<Record<string, string>>;
  },
): Promise<GatewayConnection> {
  const { orgId, credentialId, tags, ...model } = trial;
  const grant = await grants(orgId, credentialId);
  const { openAiBase, anthropicBase, host, accessToken } = await grant.child({
    // LinkConnection.child applies linkRequestName, the same conversion Pi uses.
    models: [model],
    expiresIn: 43_200,
    tags,
  });
  return { openAiBase, anthropicBase, host, key: accessToken };
}

/**
 * Copies what Dari recorded a trial's calls using into SelfBench's usage records, one row per model
 * and level at the model's list price, so its cost reads like any gateway trial's. With `judge`,
 * the calls are its LLM judge's, which the gateway forwarded to Dari (judge.ts) under a tag of
 * their own, and are recorded as a judge's, outside the trial's cost. Idempotent.
 */
export async function recordDariLinkUsage(
  grants: DariLinkGrants,
  trial: {
    orgId: number;
    credentialId: string;
    tags: Readonly<Record<string, string>>;
    judge?: boolean;
  },
  deps: {
    record: (usage: GatewayUsage) => Promise<void>;
    listCost?: (model: string, usage: TokenUsage) => number | undefined;
  },
): Promise<void> {
  const { orgId, credentialId, judge } = trial;
  const tags = judge ? { ...trial.tags, judge: "true" } : trial.tags;
  const report = await (await grants(orgId, credentialId)).usage({
    tags: { [judge ? DARI_JUDGE_TAG : "trial"]: tags.trial ?? "" },
  });
  for (const entry of report.byModel) {
    const model = dariModelId(entry.model);
    const counts = {
      input: entry.inputTokens,
      output: entry.outputTokens,
      cacheRead: entry.cacheReadTokens,
      cacheWrite: entry.cacheWriteTokens,
    };
    const cost = deps.listCost?.(model, counts);
    await deps.record({
      requestId: `${judge ? "dari-link-judge" : "dari-link"}:${tags.trial}:${model}:${entry.thinking ?? ""}`,
      orgId,
      credentialId,
      model,
      tags: { ...tags },
      status: "completed",
      inputTokens: counts.input,
      outputTokens: counts.output,
      cacheReadTokens: counts.cacheRead,
      cacheWriteTokens: counts.cacheWrite,
      costUsd: cost ?? null,
      costSource: cost === undefined ? null : "pricing",
    });
  }
}
