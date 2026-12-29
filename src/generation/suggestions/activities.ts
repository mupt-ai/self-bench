import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { withExecutionEnvironment } from "../../contracts/config/execution-environment.js";
import { loadWorkerConfig } from "../../contracts/config/index.js";
import { managedOffer } from "../../contracts/config/managed.js";
import { NO_SUGGESTIONS } from "../../contracts/docs-suggestions.js";
import { createRepoStore } from "../../db/repos.js";
import type { UsageLedger } from "../../db/usage.js";
import type { Vault } from "../../db/vault.js";
import { signToken } from "../../lib/signed-token.js";
import { holdingCapacity } from "../../sandbox/capacity.js";
import { createSandboxExecutor, SandboxCapacityError } from "../../sandbox/index.js";
import { prepareSandboxRuntime } from "../../sandbox/runtime-image.js";
import type { WorkerContext } from "../../temporal/worker-context.js";
import { meteredSandboxExecutor } from "../billing/metered-sandbox.js";
import { withUsageLedger } from "../billing/usage.js";
import {
  checkGenerationCredentials,
  generationRuntimeOwner,
  sandboxEnvironment,
} from "../settings/credentials.js";
import { generationConfigEnvironment } from "../settings/run.js";
import { suggestInSandbox } from "./sandbox.js";
import { type Attempt, failed, type Job, jobPath, readJob, type Snapshot } from "./store.js";

async function run(
  context: WorkerContext,
  vault: Vault,
  usage: UsageLedger,
  key: Attempt,
  job: Job,
) {
  const { db, sandboxApi } = context;
  if (!db || !sandboxApi) throw new Error("No sandbox gateway");
  const { orgId, repoId, runId } = key;
  const repo = await createRepoStore(db).find(orgId, job.repo);
  if (repo?.id !== repoId || !repo.docsCheck) throw new Error("Disconnected");
  const { generation } = job;
  const { settings } = generation;
  let input = await vault.records.read<Snapshot>(job.source);
  const signal = Context.current().cancellationSignal;
  if (!input && job.browserUser) {
    const grant = signToken(
      { ...key, expires: Date.now() + 60000 },
      sandboxApi.secret,
      "docs-source",
    );
    const reply = await fetch(`${sandboxApi.url.replace(/\/+$/, "")}/api/docs-source`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant}` },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]),
    });
    if (!reply.ok)
      throw new SourceError(
        reply.status === 400
          ? (await reply.json()).error
          : "Cannot read the selected docs. Check repository access and retry.",
      );
    input = await vault.records.read<Snapshot>(job.source);
  }
  if (!input || generation.ownerId !== orgId || generation.repoId !== repoId)
    throw new Error("Missing source");
  job.fileCount = input.value.fileCount;
  await checkGenerationCredentials(vault, orgId, settings, managedOffer(), process.env, {
    ...(generation.subscriptionUserId !== undefined
      ? { subscriptionUserId: generation.subscriptionUserId }
      : {}),
  });
  const env = await sandboxEnvironment(
    vault.credentials,
    generation,
    { ...process.env },
    process.env,
    "e2b",
  );
  const { execution } = loadWorkerConfig(
    generationConfigEnvironment(settings, env, undefined, "e2b"),
  );

  await prepareSandboxRuntime(execution, () => ({
    ...generationRuntimeOwner(generation, vault.records),
    signal,
  }));
  return holdingCapacity(
    vault,
    orgId,
    [settings.sandboxCredentialId, settings.modelCredentialId],
    async () => {
      const executor = meteredSandboxExecutor(createSandboxExecutor(execution, env), {
        managedModel: false,
        managedSandbox: settings.sandbox === "managed",
        sandboxProvider: execution.kind,
      });
      try {
        return await withExecutionEnvironment(env, () =>
          withUsageLedger(
            (entry) => usage.record({ ...entry, runId, orgId }),
            () => suggestInSandbox(executor, sandboxApi, job, input.value.archive, signal),
          ),
        );
      } finally {
        executor.close();
      }
    },
    true,
  );
}
class SourceError extends Error {}
const failure =
  "Could not suggest tasks. Check model and sandbox access, then retry or choose different docs.";
export function suggestionActivities(context: WorkerContext, usage: UsageLedger | undefined) {
  const { vault } = context;
  return {
    async suggestDocs(key: Attempt) {
      if (!vault || !usage) throw new Error("Missing generation vault");
      const { records } = vault;
      const { job, version } = await readJob(records, key);
      if (job.runId !== key.runId || job.status !== "queued") return;
      await records.write(jobPath(key), { ...job, status: "reading" }, version);
      let next: Job;
      try {
        const { suggestions, coverage } = await run(context, vault, usage, key, job);
        job.coverage = coverage;
        next = suggestions.length
          ? { ...job, status: "ready", suggestions }
          : failed(job, NO_SUGGESTIONS);
      } catch (error) {
        if (
          error instanceof SandboxCapacityError ||
          (error instanceof ApplicationFailure && error.type === SandboxCapacityError.type)
        ) {
          await records.write(jobPath(key), job, version + 1);
          throw ApplicationFailure.nonRetryable(
            "Waiting for sandbox capacity",
            SandboxCapacityError.type,
          );
        }
        next = failed(job, error instanceof SourceError ? error.message : failure);
      }
      await records.write(jobPath(key), next, version + 1);
    },
    async failDocsSuggestions(key: Attempt) {
      if (!vault) return;
      const { job, version } = await readJob(vault.records, key);
      if (job.runId === key.runId && (job.status === "queued" || job.status === "reading"))
        await vault.records.write(jobPath(key), failed(job, failure), version);
    },
  };
}
