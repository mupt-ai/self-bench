import { z } from "zod";
import { MAX_DOC_ARCHIVE_BASE64 } from "../../contracts/docs-checks.js";
import { MAX_VARIANT_LABEL_LENGTH } from "../../contracts/variants.js";
import type { ConnectedRepo } from "../../db/repos.js";
import { runnable } from "../../db/task-record.js";
import type { TaskEnvironmentRecord, TaskVariantRecord } from "../../db/task-variants.js";
import type { Org, User } from "../../db/users.js";
import { stageRevisionDraft, submittedDraft } from "../../generation/tasks/revision.js";
import { environmentRequestSchema, stageVariantDraft } from "../../generation/tasks/variant.js";
import { validateDocsArchive } from "../../lib/docs-archive.js";
import { sha256 } from "../../lib/hash.js";
import { generationProperties, track } from "../../lib/telemetry/posthog.js";
import { environmentItem } from "./environment-items.js";
import { requestedGeneration } from "./generation-request.js";
import { type RevisionRouteOptions, startRevision } from "./task-feedback.js";
import { requestedVerification } from "./verification-request.js";

const docsEnvironment = z.strictObject({
  name: z.string().trim().min(1).max(MAX_VARIANT_LABEL_LENGTH),
  archive: z.base64().min(1).max(MAX_DOC_ARCHIVE_BASE64),
  archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.unknown().optional(),
});

/** At most this many variant checks start at once while an environment builds. */
const STARTING = 4;

export async function buildEnvironment(
  options: RevisionRouteOptions,
  { user, tenant, repo }: { user: User; tenant: Org; repo: ConnectedRepo },
  raw: Record<string, unknown>,
  docs: boolean,
  environment?: TaskEnvironmentRecord,
) {
  const tasks = options.tasks;
  const store = tasks.variants;
  const reply = <T extends Record<string, unknown>>(status: number, body: T) => ({ status, body });
  const scriptInput = !environment && !docs ? environmentRequestSchema.safeParse(raw) : undefined;
  const docsInput = docs ? docsEnvironment.safeParse(raw) : undefined;
  const invalid = [scriptInput, docsInput].find((parsed) => parsed?.success === false);
  if (invalid?.success === false) {
    const issue = invalid.error.issues[0];
    return reply(400, {
      error: issue
        ? `${issue.path.join(".") || "environment"}: ${issue.message}`
        : "Invalid environment",
    });
  }
  if (environment && environment.script === undefined && !environment.docsSnapshot) {
    return reply(409, { error: "This environment recorded no script to build again." });
  }
  const verification =
    raw.generation && typeof raw.generation === "object" && "verificationOnly" in raw.generation;
  const requested = verification
    ? await requestedVerification(options, { orgId: tenant.id, repoId: repo.id }, raw.generation)
    : await requestedGeneration(
        options,
        { orgId: tenant.id, repoId: repo.id },
        raw.generation,
        user,
      );
  if ("status" in requested) {
    return reply(requested.status, requested.body);
  }
  const { generation } = requested;
  const [approved, variants] = await Promise.all([
    tasks.listForRepo(repo.id).then((found) => found.filter(runnable)),
    store.listForRepo(repo.id),
  ]);
  // A task with a variant ready or still checking in this environment needs no other.
  const covered = new Set(
    variants
      .filter(
        (variant) =>
          variant.environmentId === environment?.id &&
          (variant.pipelineStatus === "in_progress" || variant.pipelineStatus === "accepted"),
      )
      .map((variant) => variant.parentId),
  );
  const pending = approved.filter(
    (task) => !covered.has(task.id) && (task.sourcePr !== undefined || task.title !== undefined),
  );
  if (pending.length === 0) {
    return reply(409, {
      error: environment
        ? "Every approved task is ready or being checked in this environment."
        : "Approve a task first: an environment builds every approved task.",
    });
  }
  let saved = environment;
  let archive: Uint8Array | undefined;
  if (docsInput?.success) {
    const { name, archiveSha256 } = docsInput.data;
    let fileCount: number;
    try {
      const bytes = Buffer.from(docsInput.data.archive, "base64");
      if (sha256(bytes) !== archiveSha256)
        throw new Error("Documentation archive integrity check failed.");
      ({ archive, fileCount } = await validateDocsArchive(bytes));
    } catch (error) {
      return reply(400, {
        error: error instanceof Error ? error.message : "Invalid documentation archive.",
      });
    }
    // Only the server chooses the key. Build Missing Tasks uses this exact, integrity-checked
    // artifact from the dataset's row, never a client reference or the current GitHub contents.
    const ref = await options.artifacts.put(
      `docs-environments/${repo.id}/${sha256(archive)}.tar.gz`,
      archive,
      "application/gzip",
    );
    saved = await store.createEnvironment({
      repoId: repo.id,
      name,
      docsSnapshot: { sha256: archiveSha256, archive: ref, fileCount },
      createdBy: user.id,
    });
  } else if (scriptInput?.success) {
    saved = await store.createEnvironment({
      repoId: repo.id,
      ...scriptInput.data.environment,
      createdBy: user.id,
    });
  } else if (environment?.docsSnapshot?.fileCount) {
    archive = await options.artifacts.get(environment.docsSnapshot.archive);
  }
  if (!saved) throw new Error("Missing environment.");
  const { id: environmentId, name: environmentName, script } = saved;
  // Docker treats a tar with no entries as a regular file. An empty PR side changes nothing.
  const emptyDocs = saved.docsSnapshot?.fileCount === 0;
  const changes = archive
    ? { docsArchive: archive }
    : { name: environmentName, script: script ?? "" };
  const failures: string[] = [];
  for (let at = 0; at < pending.length; at += STARTING) {
    await Promise.all(
      pending.slice(at, at + STARTING).map(async (task) => {
        const draft = await submittedDraft(options.artifacts, task);
        if (!draft) return failures.push(`${task.taskId}: never submitted a draft`);
        let reserved: TaskVariantRecord | undefined;
        const started = await startRevision(options, {
          repo,
          task,
          user,
          feedback: `Environment: ${environmentName}`,
          verifyOnly: true,
          // Its Dockerfile is the task's plus the environment's steps: reuse the task's layers.
          cacheFrom: task.runId,
          // The variant's own run holds its changed draft, so it never depends on the task's.
          stage: (variantRunId) =>
            emptyDocs
              ? stageRevisionDraft(options.artifacts, variantRunId, draft)
              : stageVariantDraft(options.artifacts, variantRunId, draft, changes),
          reserve: async (row) => {
            reserved = await store.reserve({
              environmentId,
              parentId: task.id,
              repoId: repo.id,
              runId: row.runId,
              candidateId: row.candidateId,
              taskId: row.taskId,
              startedBy: row.startedBy,
            });
            return reserved;
          },
          ...(generation ? { generation } : {}),
        }).catch(async (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          // A build that never started settles as failed, so Build Missing Tasks tries it again.
          if (reserved)
            await store.settle(reserved.runId, reserved.candidateId, {
              pipelineStatus: "infrastructure_failed",
              stage: "verifying",
              reason: `The check could not start: ${message}`,
            });
          return { status: 500, error: message };
        });
        if ("status" in started) failures.push(`${task.taskId}: ${started.error}`);
      }),
    );
  }
  track(
    user,
    environment ? "environment rebuilt" : "environment created",
    {
      ...(generation ? generationProperties(generation.settings) : {}),
      tasks: String(pending.length),
    },
    tenant,
  );
  return reply(environment ? 202 : 201, {
    environment: environmentItem(saved, await store.listForRepo(repo.id)),
    ...(failures.length ? { failures } : {}),
  });
}
