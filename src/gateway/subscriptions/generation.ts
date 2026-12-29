import { and, eq } from "drizzle-orm";
import { docsSuggestionJobPath } from "../../contracts/docs-suggestions.js";
import {
  type GenerationReference,
  generationGrantPath,
  generationRecordPath,
  generationReferenceSchema,
} from "../../contracts/generation.js";
import type { Database } from "../../db/client.js";
import { tasks } from "../../db/core-schema.js";
import { generationBatches } from "../../db/generation-schema.js";
import type { Vault } from "../../db/vault.js";
import { servedModelCost } from "../live-catalog.js";
import type { GatewayUsage } from "../platform.js";
import type { TrialKey } from "../trial-key.js";
import type { createGatewayUsageStore } from "../usage-store.js";
import { accounts } from "./accounts.js";
import { serveSubscription } from "./serve.js";

type UsageRecorder = (entry: GatewayUsage) => void;

interface StoredDocsJob {
  readonly runId?: unknown;
  readonly status?: unknown;
  readonly deadline?: unknown;
  readonly generation?: unknown;
}

interface StoredAgentGrant {
  readonly userId?: unknown;
  readonly credentialId?: unknown;
  readonly model?: unknown;
  readonly stage?: unknown;
  readonly expiresAt?: unknown;
}

/**
 * Serves one task-generation or docs-suggestion model call on the owner's private Codex
 * subscription. The signed key is bound to the persisted generation or docs-suggestion record, the
 * owner, the credential, and the stage's resolved model. OAuth tokens never leave the gateway.
 */
export async function generationCall(
  db: Database,
  vault: Vault,
  usage: ReturnType<typeof createGatewayUsageStore>,
  key: TrialKey,
  request: Request,
  recordUsage?: UsageRecorder,
) {
  const refused = () =>
    Response.json({ error: { message: "Private subscription unavailable." } }, { status: 403 });
  const generation = key.generation;
  const { orgId, model, credentialId, tags } = key;
  if (!generation || !model || !credentialId || request.method !== "POST") return refused();
  const docs = generation.stage === "docs-suggestions";
  const expectedPath = docs ? "/v1/chat/completions" : "/v1/responses";
  if (new URL(request.url).pathname !== expectedPath || !model.startsWith("openai/"))
    return refused();
  try {
    const body = await request.clone().json();
    if (body?.model !== `dari/model/${model}`) return refused();
    const reference = await authorizedReference(db, vault, orgId, credentialId, model, generation);
    if (!reference) return refused();
    const mine = accounts(vault, { orgId, userId: generation.userId });
    const account = (await mine.list()).find((entry) => entry.id === credentialId);
    const serves = account?.linkModels?.models.some((entry) => entry.id === model);
    if (account?.subscription !== "openai_codex" || account.auth !== "codex-login" || !serves)
      return refused();
    const credentials = await mine.current(credentialId);
    if (credentials.provider !== "openai_codex") return refused();
    const recorder = recordUsage
      ? {
          async record(entry: GatewayUsage) {
            recordUsage({
              ...entry,
              ...(tags.docsModel ? { docsModel: tags.docsModel } : {}),
            });
          },
        }
      : usage;
    return await serveSubscription(request, recorder, {
      orgId,
      credentialId,
      model,
      credentials,
      tags,
      listCost: (used) => servedModelCost(model, used),
    });
  } catch {
    return refused();
  }
}

async function authorizedReference(
  db: Database,
  vault: Vault,
  orgId: number,
  credentialId: string,
  model: string,
  generation: NonNullable<TrialKey["generation"]>,
): Promise<GenerationReference | undefined> {
  const stage = generation.stage === "verifier" ? "verifier" : "author";
  let raw: unknown;
  if (generation.stage === "docs-suggestions") {
    if (!generation.docsJob) return undefined;
    const saved = await vault.records.read<StoredDocsJob>(
      docsSuggestionJobPath({
        orgId,
        repoId: generation.docsJob.repoId,
        id: generation.docsJob.id,
      }),
    );
    const job = saved?.value;
    if (
      !job ||
      job.runId !== generation.runId ||
      job.status !== "reading" ||
      typeof job.deadline !== "number" ||
      job.deadline <= Date.now()
    )
      return undefined;
    raw = job.generation;
  } else {
    if (!generation.grant) return undefined;
    const [saved, grantRecord] = await Promise.all([
      vault.records.read(generationRecordPath(generation.runId)),
      vault.records.read<StoredAgentGrant>(generationGrantPath(generation.runId, generation.grant)),
    ]);
    const grant = grantRecord?.value;
    if (
      !grant ||
      grant.userId !== generation.userId ||
      grant.credentialId !== credentialId ||
      grant.model !== model ||
      grant.stage !== stage ||
      typeof grant.expiresAt !== "number" ||
      grant.expiresAt <= Date.now()
    )
      return undefined;
    raw = saved?.value;
  }
  const parsed = generationReferenceSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const reference = parsed.data;
  if (
    reference.verificationOnly ||
    (reference.orgId ?? reference.ownerId) !== orgId ||
    reference.subscriptionUserId !== generation.userId ||
    reference.settings.modelAccess !== "credential" ||
    reference.settings.modelCredentialId !== credentialId
  )
    return undefined;
  const route = reference.routes?.[stage];
  if (route?.provider !== "openai-codex" || route.model !== model) return undefined;
  if (generation.stage !== "docs-suggestions") {
    if (generation.runId.startsWith("batch-")) {
      const [batch] = await db
        .select({ state: generationBatches.state })
        .from(generationBatches)
        .where(eq(generationBatches.runId, generation.runId));
      const phase = batch?.state.phase;
      if (phase !== "discovering" && phase !== "authoring") return undefined;
    }
    const rows = await db
      .select({ status: tasks.pipelineStatus })
      .from(tasks)
      .where(and(eq(tasks.repoId, reference.repoId), eq(tasks.runId, generation.runId)));
    if (rows.length > 0 && !rows.some((row) => row.status === "in_progress")) return undefined;
  }
  return reference;
}
