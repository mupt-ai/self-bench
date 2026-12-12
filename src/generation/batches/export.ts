import type { ArtifactStore } from "../../artifacts/index.js";
import { loadWorkerConfig } from "../../contracts/config/index.js";
import { stampedManagedHarbor } from "../../contracts/config/managed.js";
import type { UsageLedger } from "../../db/usage.js";
import type { Vault } from "../../db/vault.js";
import { holdingCapacity } from "../../sandbox/capacity.js";
import { createSandboxExecutor } from "../../sandbox/index.js";
import { prepareSandboxRuntime } from "../../sandbox/runtime-image.js";
import { withTaskSandbox } from "../../sandbox/task-context.js";
import { meteredSandboxExecutor } from "../billing/metered-sandbox.js";
import { withUsageLedger } from "../billing/usage.js";
import { buildExport } from "../pipeline/export.js";
import { generationEnvironment, generationRuntimeOwner } from "../settings/credentials.js";
import { generationConfigEnvironment } from "../settings/run.js";
import type { GenerationBatch } from "./types.js";

/** Resolve only this run's provider account; never launch repo tools in the API process. */
export async function exportBatch(
  batch: GenerationBatch,
  artifacts: ArtifactStore,
  vault?: Vault,
  usage?: UsageLedger,
) {
  const generation = batch.run.generation;
  let env = process.env;
  if (generation) {
    if (!vault) throw Error("Export credentials unavailable");
    const managedHarbor = stampedManagedHarbor(batch.run.version.harborEnvironment);
    env = await generationEnvironment(vault, batch.run.runId, generation, env, managedHarbor);
    env = generationConfigEnvironment(
      generation.settings,
      env,
      batch.run.version.sandboxImage,
      managedHarbor,
    );
  }
  const config = loadWorkerConfig(env);
  await prepareSandboxRuntime(config.execution, () => {
    if (!vault || !generation) throw new Error("Managed export template credentials unavailable");
    return generationRuntimeOwner(generation, vault.records);
  });
  const inner = createSandboxExecutor(config.execution, env);
  const orgId = generation && (generation.orgId ?? generation.ownerId);
  const executor =
    generation && usage
      ? meteredSandboxExecutor(inner, {
          managedModel: generation.settings.modelAccess === "managed",
          managedSandbox: generation.settings.sandbox === "managed",
          model: generation.settings.authorModel,
          sandboxProvider: batch.run.version.executionBackend,
        })
      : inner;
  try {
    // Reserve once around the synchronous export rather than retrying a full export when
    // another batch is using this account. No detached sandbox survives this operation.
    const runExport = () =>
      withTaskSandbox(executor, () =>
        buildExport(
          artifacts,
          {
            run: batch.run,
            tasks: batch.candidates.flatMap((item) =>
              item.result?.task
                ? [
                    {
                      task: item.result.task,
                      ...(item.candidate.kind === "feature"
                        ? {}
                        : { sourcePr: item.candidate.sourcePr }),
                    },
                  ]
                : [],
            ),
          },
          `application-${crypto.randomUUID()}`,
        ),
      );
    const limitedExport = () =>
      vault && orgId
        ? holdingCapacity(vault, orgId, [generation.settings.sandboxCredentialId], runExport)
        : runExport();
    if (!generation || !usage) return await limitedExport();
    return await withUsageLedger(
      async (entry) =>
        usage.record({
          ...entry,
          runId: batch.run.runId,
          orgId: generation.orgId ?? generation.ownerId,
        }),
      limitedExport,
    );
  } finally {
    executor.close();
  }
}
