import { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { withExecutionEnvironment } from "../../contracts/config/execution-environment.js";
import { loadWorkerConfig, type SelfBenchWorkerConfig } from "../../contracts/config/index.js";
import { stampedManagedHarbor } from "../../contracts/config/managed.js";
import { generationExecutionBackend } from "../../contracts/generation.js";
import type { RunRequest } from "../../contracts/index.js";
import { TASK_LIMITS } from "../../contracts/task.js";
import type { UsageLedger } from "../../db/usage.js";
import type { Vault } from "../../db/vault.js";
import { type DariLinkGrants, dariRefusal } from "../../gateway/dari-link/link.js";
import { PI_DARI_LINK_KEY } from "../../harnesses/pi/model-auth.js";
import {
  capacityLimitedSandbox,
  credentialsCapacity,
  holdingCapacity,
} from "../../sandbox/capacity.js";
import { createSandboxExecutor, type SandboxExecutor } from "../../sandbox/index.js";
import { prepareSandboxRuntime } from "../../sandbox/runtime-image.js";
import { meteredSandboxExecutor } from "../billing/metered-sandbox.js";
import { withUsageLedger } from "../billing/usage.js";
import {
  generationEnvironment,
  generationRuntimeOwner,
  stageAuthoring,
} from "../settings/credentials.js";
import { generationDariLink } from "../settings/dari-link.js";
import { generationConfigEnvironment } from "../settings/run.js";
import { safeHeartbeat } from "./helpers.js";

export async function withGenerationRuntime<T>(
  config: SelfBenchWorkerConfig,
  vault: Vault | undefined,
  run: RunRequest,
  stage: "author" | "verifier",
  legacySandbox: SandboxExecutor,
  action: (
    sandbox: SandboxExecutor,
    environment: SelfBenchWorkerConfig["harborEnvironment"],
    configuredRun: RunRequest,
  ) => Promise<T>,
  usage?: UsageLedger,
  /** "agent" sandboxes call the model; "compile" sandboxes do not; "harbor" runs Harbor checks. */
  work: "agent" | "compile" | "harbor" = "agent",
  /** A worker's Dari Link tokens, which a stage on a Dari connection mints its child token from. */
  dariLink?: DariLinkGrants,
) {
  if (!run.generation) return action(legacySandbox, config.harborEnvironment, run);
  if (run.generation.verificationOnly && work === "agent")
    throw ApplicationFailure.nonRetryable(
      "Verification-only runs cannot start model agents.",
      "GenerationConfiguration",
    );
  let env: NodeJS.ProcessEnv;
  try {
    if (!vault) throw new Error("Generation credentials are not configured on this worker.");
    env = await generationEnvironment(
      vault,
      run.runId,
      run.generation,
      process.env,
      stampedManagedHarbor(run.version.harborEnvironment),
    );
  } catch (error) {
    throw ApplicationFailure.nonRetryable(
      error instanceof Error ? error.message : "Generation credentials unavailable",
      "GenerationConfiguration",
    );
  }
  const settings = run.generation.settings;
  let authoring: Awaited<ReturnType<typeof stageAuthoring>> | undefined;
  try {
    authoring = run.generation.verificationOnly
      ? undefined
      : await stageAuthoring(vault.credentials, run.generation, stage);
  } catch (error) {
    throw ApplicationFailure.nonRetryable(
      error instanceof Error ? error.message : "Generation credentials unavailable",
      "GenerationConfiguration",
    );
  }
  // A Dari connection's stage calls the gateway on a child token minted for its model now, which
  // Pi takes from the environment (PI_DARI_LINK_KEY) and its models.json (generation/settings).
  let dari: Awaited<ReturnType<typeof generationDariLink>> | undefined;
  if (authoring?.provider === "dari-link") {
    if (!dariLink)
      throw ApplicationFailure.nonRetryable(
        "Dari Link is not configured on this worker.",
        "GenerationConfiguration",
      );
    try {
      dari = await generationDariLink(dariLink, {
        orgId: run.generation.orgId ?? run.generation.ownerId,
        credentialId: settings.modelCredentialId ?? "",
        runId: run.runId,
        role: stage,
        model: authoring.model,
        reasoning: authoring.reasoningEffort,
      });
    } catch (error) {
      // Dari's refusal is final; Dari being unreachable is retried.
      const refusal = dariRefusal(error);
      throw refusal ? ApplicationFailure.nonRetryable(refusal, "GenerationConfiguration") : error;
    }
    env = { ...env, [PI_DARI_LINK_KEY]: dari.key };
  }
  let selected: SelfBenchWorkerConfig;
  try {
    if (
      run.version.executionBackend !== generationExecutionBackend(settings.sandbox) ||
      (settings.sandboxImage && settings.sandboxImage !== run.version.sandboxImage)
    )
      throw new Error("Generation runtime does not match its saved configuration.");
    selected = loadWorkerConfig(
      generationConfigEnvironment(
        settings,
        env,
        run.version.sandboxImage,
        stampedManagedHarbor(run.version.harborEnvironment),
      ),
    );
    if (selected.harborEnvironment !== run.version.harborEnvironment)
      throw new Error("Harbor verification does not match its saved configuration.");
  } catch (error) {
    throw ApplicationFailure.nonRetryable(
      error instanceof Error ? error.message : "Generation runtime unavailable",
      "GenerationConfiguration",
    );
  }
  // A run stamped with the managed E2B template must find it in the run's account before the
  // first sandbox request; build it there if absent.
  const generation = run.generation;
  try {
    await prepareSandboxRuntime(selected.execution, () => ({
      ...generationRuntimeOwner(generation, vault.records),
      onLog: safeHeartbeat,
      signal: Context.current().cancellationSignal,
    }));
  } catch (error) {
    // Cancellation must propagate as cancellation, not a non-retryable configuration failure.
    if (Context.current().cancellationSignal.aborted)
      throw new CancelledFailure("activity cancellation requested");
    throw ApplicationFailure.nonRetryable(
      error instanceof Error ? error.message : "Managed E2B template unavailable",
      "GenerationConfiguration",
    );
  }
  const execution =
    "timeoutCapMs" in selected.execution
      ? {
          ...selected.execution,
          timeoutCapMs: Math.min(
            selected.execution.timeoutCapMs,
            run.version.sandboxTimeoutCapMs ?? selected.execution.timeoutCapMs,
          ),
        }
      : selected.execution;
  const piModels = dari?.piModels ?? authoring?.piModels;
  const configuredRun = authoring
    ? {
        ...run,
        authoring: {
          ...run.authoring,
          provider: authoring.provider as RunRequest["authoring"]["provider"],
          model: authoring.model,
          reasoningEffort: authoring.reasoningEffort as RunRequest["authoring"]["reasoningEffort"],
          ...(piModels ? { piModels } : {}),
        },
      }
    : run;
  const orgId = generation.orgId ?? generation.ownerId;
  // Agent sandboxes also hold a slot of the model credential they call; stopping any sandbox
  // releases both, which is a no-op for one that never took the model's.
  const capacity = await credentialsCapacity(
    vault,
    orgId,
    [settings.sandboxCredentialId, ...(work === "compile" ? [] : [settings.modelCredentialId])],
    true,
  );
  const sandbox = createSandboxExecutor(execution, env);
  const metered = meteredSandboxExecutor(
    capacity ? capacityLimitedSandbox(sandbox, capacity) : sandbox,
    {
      managedModel: !generation.verificationOnly && settings.modelAccess === "managed",
      managedSandbox: settings.sandbox === "managed",
      ...(authoring
        ? {
            model: stage === "verifier" ? settings.verifierModel : settings.authorModel,
            provider: authoring.provider,
            ...(authoring.rates ? { rates: authoring.rates } : {}),
          }
        : {}),
      sandboxProvider: selected.execution.kind,
    },
  );
  return withExecutionEnvironment(env, async () =>
    withUsageLedger(
      async (entry) =>
        usage?.record({
          ...entry,
          runId: run.runId,
          orgId: generation.orgId ?? generation.ownerId,
        }),
      async () => {
        try {
          if (work !== "harbor")
            return await action(metered, selected.harborEnvironment, configuredRun);
          // Harbor creates its own sandboxes outside the JS executor. Hold one shared slot for
          // the entire check (nop and oracle run sequentially), including build and teardown.
          return await holdingCapacity(
            vault,
            orgId,
            [settings.harborCredentialId],
            () => action(metered, selected.harborEnvironment, configuredRun),
            true,
            // Generation gates run the task.toml written by generation/task/render.ts.
            TASK_LIMITS.memoryMb,
          );
        } finally {
          metered.close();
        }
      },
    ),
  );
}
