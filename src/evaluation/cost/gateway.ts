import type { CredentialInfo } from "../../db/credentials.js";
import { type DariLinkGrants, recordDariLinkUsage } from "../../gateway/dari-link/link.js";
import type { GatewayUsage } from "../../gateway/platform.js";
import type { createGatewayUsageStore } from "../../gateway/usage-store.js";
import type { SandboxCallback } from "../../generation/pipeline/sandbox-job.js";
import { reportError } from "../../lib/telemetry/sentry.js";
import { servedModelCost } from "../../model-gateways/catalog.js";
import { gatewayModelId, gatewayTrialTag } from "../trials/gateway.js";
import type { EvaluationRun, EvaluationTrial } from "../types.js";
import { dariTrialCost } from "./dari/cost.js";
import { measureMuseCodeCost } from "./muse-code.js";

/** SelfBench's model gateway, which a trial's agent and judge reach their models through. */
export interface TrialGateway {
  /** The API's address as sandboxes reach it, and the secret its trial keys are signed with. */
  readonly api: SandboxCallback;
  /** What the gateway recorded each trial's calls cost, and the tokens they used on each model. */
  readonly usage: Pick<ReturnType<typeof createGatewayUsageStore>, "trialCost" | "trialModels">;
  /** Dari Link grants: to mint a trial's child token, and read back what its calls used. */
  readonly dariLink?: DariLinkGrants;
  /** Saves a call's usage where `usage` reads it: a Dari Link trial's, read back from Dari. */
  readonly recordUsage?: (usage: GatewayUsage) => Promise<void>;
}

/**
 * Authoritative solver cost from `gateway_requests`: the provider's reported charge when given,
 * else the gateway's list price. When any token-bearing call went unpriced, cost stays unknown
 * rather than falling back to harness transcript estimates.
 */
async function gatewayTrialCost(
  gateway: TrialGateway,
  orgId: number,
  run: EvaluationRun,
  index: number,
  auth: CredentialInfo["auth"],
  subagentAuth?: CredentialInfo["auth"],
): Promise<Pick<EvaluationTrial, "apiCostUsd" | "billedCostUsd" | "costSource">> {
  const cost = await gateway.usage.trialCost(orgId, gatewayTrialTag(run, index));
  if (!cost?.complete) return {};
  const billed = auth === "api-key" && (!run.subagent || subagentAuth === "api-key");
  return {
    apiCostUsd: cost.costUsd,
    ...(billed ? { billedCostUsd: cost.costUsd } : {}),
    costSource: "gateway",
  };
}

/**
 * Authoritative model verification and token usage from `gateway_requests`, covering both
 * single-model runs and runs with a delegated subagent model.
 */
async function gatewayTrialUsage(
  gateway: TrialGateway,
  orgId: number,
  run: EvaluationRun,
  index: number,
): Promise<Pick<EvaluationTrial, "modelVerified" | "tokenUsage" | "subagentCalls">> {
  const models = await gateway.usage.trialModels(orgId, gatewayTrialTag(run, index));
  if (models.length === 0) return {};
  const own = gatewayModelId(run);
  const served = new Set([own, ...(run.subagent ? [run.subagent.model] : [])]);
  const sum = (count: (usage: (typeof models)[number]) => number) =>
    models.reduce((total, usage) => total + count(usage), 0);
  return {
    modelVerified:
      models.some((usage) => usage.model === own) &&
      models.every((usage) => served.has(usage.model)),
    tokenUsage: {
      input: sum((usage) => usage.input),
      output: sum((usage) => usage.output),
      cacheRead: sum((usage) => usage.cacheRead),
      cacheWrite: sum((usage) => usage.cacheWrite),
    },
    ...(run.subagent
      ? { subagentCalls: models.find((usage) => usage.model === run.subagent?.model)?.calls ?? 0 }
      : {}),
  };
}

/**
 * Measures what a finished trial used and cost. Gateway trials read model verification, token
 * counts, and cost strictly from the gateway's ledger (`gateway_requests`); only the two direct
 * routes (Muse Code on Meta and Pi on Dari's router) read their own direct-route records.
 */
export async function measureTrial(
  run: EvaluationRun,
  trial: EvaluationTrial,
  index: number,
  /** Harbor's transcripts and result, and the environment its process ran with. */
  harbor: { records: Map<string, string>; result: unknown; child: NodeJS.ProcessEnv },
  /** The auths of the run's credentials, and where the gateway recorded its calls. */
  route: {
    modelAuth: CredentialInfo["auth"];
    subagentAuth?: CredentialInfo["auth"] | undefined;
    gateway?: { at: TrialGateway; orgId: number } | undefined;
    /** The Dari connection the trial's LLM judge called with, whose usage Dari reports. */
    dariJudge?: { at: TrialGateway; orgId: number; credentialId: string } | undefined;
  },
): Promise<Partial<EvaluationTrial>> {
  const { gateway, dariJudge } = route;
  // Its judge's calls on a Dari connection are recorded as a judge's, outside the trial's cost.
  if (dariJudge?.at.dariLink && dariJudge.at.recordUsage)
    await recordDariLinkUsage(
      dariJudge.at.dariLink,
      {
        orgId: dariJudge.orgId,
        credentialId: dariJudge.credentialId,
        tags: { trial: gatewayTrialTag(run, index) },
        judge: true,
      },
      { record: dariJudge.at.recordUsage, listCost: servedModelCost },
    ).catch((error: unknown) => reportError(error, { tags: { route: "dari-link-usage" } }));
  // A Dari Link trial called Dari directly: its usage is Dari's to report, copied here first.
  const { dariLink, recordUsage } = gateway?.at ?? {};
  const credentialId = run.credentials?.modelCredentialId;
  if (gateway && credentialId && route.modelAuth === "dari-link" && dariLink && recordUsage)
    await recordDariLinkUsage(
      dariLink,
      {
        orgId: gateway.orgId,
        credentialId,
        tags: { trial: gatewayTrialTag(run, index) },
      },
      { record: recordUsage, listCost: servedModelCost },
    ).catch((error: unknown) => reportError(error, { tags: { route: "dari-link-usage" } }));
  if (gateway) {
    const [usage, cost] = await Promise.all([
      gatewayTrialUsage(gateway.at, gateway.orgId, run, index),
      gatewayTrialCost(gateway.at, gateway.orgId, run, index, route.modelAuth, route.subagentAuth),
    ]);
    return { ...usage, ...cost };
  }
  if (trial.harness === "muse-code") {
    const muse = measureMuseCodeCost(harbor.records, harbor.result);
    if (!muse) return {};
    return {
      modelVerified: muse.modelVerified,
      tokenUsage: muse.tokenUsage,
      ...(muse.apiCostUsd === undefined
        ? {}
        : { apiCostUsd: muse.apiCostUsd, costSource: "reference-rates" as const }),
    };
  }
  return await dariTrialCost(run, trial, harbor.child, harbor.records);
}
