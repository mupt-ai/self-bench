import { setTimeout as sleep } from "node:timers/promises";
import { LinkError } from "@mupt-ai/dari-gateway/link/client";
import {
  createLink,
  type LinkAppOptions,
  type LinkConnectionStore,
} from "@mupt-ai/dari-gateway/link/connection";
import type { TokenUsage } from "../../contracts/evaluation.js";
import type { Vault } from "../../db/vault.js";
import type { GatewayConnection } from "../connection.js";
import type { GatewayUsage } from "../platform.js";
import { dariModelId, isCloudLink, readDariLinkSecret } from "./connection.js";

/** Dari Link's redirect URI, reached only when the popup lost its opener (credentials.ts). */
export const DARI_LINK_CALLBACK_PATH = "/api/dari-link/callback";

export type DariLinkApp = LinkAppOptions & {
  readonly redirectUri?: string;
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
  return {
    gatewayUrl,
    clientId,
    clientSecret,
    ...(redirectUri ? { redirectUri } : {}),
  };
}

/**
 * The Dari tag an LLM judge's calls carry for their trial (judge.ts): never `trial`, which the
 * trial's own calls on the same connection carry and are read back by.
 */
export const DARI_JUDGE_TAG = "judge-trial";

/** Bind the SDK to SelfBench's encrypted credential and row lock. */
export type DariLinkGrants = ReturnType<typeof dariLinkGrants>;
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

export function dariLinkGrants(credentials: Credentials, app: DariLinkApp | undefined) {
  const link = app && createLink(app);
  return async (orgId: number, id: string) => {
    if (!link) throw new LinkError("not_configured", "Dari Link is not configured here", 503);
    const store = linkStore(credentials, orgId, id);
    return link.connection({
      ...store,
      async load() {
        const secret = await store.load();
        if (secret && !isCloudLink(secret))
          throw new LinkError(
            "cloud_required",
            "Choose Update Plans to reconnect with credentials kept by Dari.",
            403,
          );
        return secret;
      },
    });
  };
}

/** Dari's refusal as a sentence for the run's error, or undefined when it may pass on retry. */
export function dariRefusal(error: unknown): string | undefined {
  if (!(error instanceof LinkError)) return undefined;
  if (error.code === "not_configured") return "Dari Link is not configured on this worker.";
  if (error.code === "cloud_required") return error.message;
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
 * Whether Dari, or the connection to it, failed in a way the same request may pass on retry: a
 * gateway status Dari sends while restarting or overloaded, or the connection dropping. Dari's
 * refusals (4xx, a revoked grant) are final.
 */
export function dariUnavailable(error: unknown): boolean {
  if (error instanceof LinkError) return [429, 500, 502, 503, 504].includes(error.status);
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  // Node reports ECONNRESET and the like; Bun reports ConnectionRefused and ConnectionClosed.
  const code = (error as { code?: unknown }).code;
  return (
    (typeof code === "string" &&
      /^(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ConnectionRefused|ConnectionClosed|UND_ERR_)/.test(
        code,
      )) ||
    /socket connection was closed|socket hang up|fetch failed|unable to connect/i.test(
      error.message,
    )
  );
}

/** Reads of Dari's usage ledger: three tries in all, a second and then two apart. */
const USAGE_READ_DELAYS_MS: readonly number[] = [1_000, 2_000];

/**
 * Copies what Dari recorded a trial's calls using into SelfBench's usage records, one row per model
 * and level at the model's list price, so its cost reads like any gateway trial's. With `judge`,
 * the calls are its LLM judge's, which the gateway forwarded to Dari (judge.ts) under a tag of
 * their own, and are recorded as a judge's, outside the trial's cost. Idempotent: rows are keyed by
 * trial, model and level, and the store keeps the first.
 *
 * The read is a GET that spends nothing, so a 5xx or dropped connection is retried a bounded number
 * of times (USAGE_READ_DELAYS_MS, about three seconds in all) before the error is thrown; nothing is recorded
 * until a whole report arrives. The trial's guard is not followed: a trial it stopped still records
 * what it used.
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
  const read = async () =>
    (await grants(orgId, credentialId)).usage({
      tags: { [judge ? DARI_JUDGE_TAG : "trial"]: tags.trial ?? "" },
    });
  let report: Awaited<ReturnType<typeof read>>;
  for (let attempt = 0; ; attempt += 1) {
    try {
      report = await read();
      break;
    } catch (error) {
      const delay = USAGE_READ_DELAYS_MS[attempt];
      if (delay === undefined || !dariUnavailable(error)) throw error;
      await sleep(delay);
    }
  }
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
