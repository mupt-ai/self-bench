import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { ApplicationFailure } from "@temporalio/common";
import { z } from "zod";
import type { RunRequest } from "../../contracts/index.js";
import { type LocalAttempt, localAttemptSchema } from "../../contracts/local-generation.js";
import type { LocalGenerationStore } from "../../db/local-generation.js";
import { withHeartbeats } from "../pipeline/helpers.js";

function unavailable(message: string) {
  return ApplicationFailure.nonRetryable(message, "LocalGenerationUnavailable");
}

function localScope(run: RunRequest) {
  const config = run.generation;
  if (config?.settings.modelAccess !== "local" || !config.localOwner)
    throw unavailable("This batch does not have a local owner.");
  return {
    runId: run.runId,
    orgId: config.orgId ?? config.ownerId,
    repoId: config.repoId,
    owner: config.localOwner,
  };
}

export async function requireLocalRun(store: LocalGenerationStore | undefined, run: RunRequest) {
  if (!store || !(await store.active(localScope(run))))
    throw unavailable("This local batch was revoked or its owner lost workspace access.");
  return store;
}

/** A new Temporal attempt always needs new consent. A lost or revoked lease never falls back. */
export async function localJob<T extends z.ZodType>(
  store: LocalGenerationStore,
  run: RunRequest,
  stage: LocalAttempt["stage"],
  prompt: string,
  output: T,
): Promise<z.output<T>> {
  const scope = localScope(run);
  const id = randomUUID();
  const parsed = localAttemptSchema.safeParse({
    id,
    stage,
    prompt,
    model:
      stage === "review"
        ? run.generation?.settings.verifierModel
        : run.generation?.settings.authorModel,
    schema: z.toJSONSchema(output),
  });
  if (!parsed.success)
    throw unavailable("The context for this local attempt exceeds the supported limits.");
  return withHeartbeats(`Waiting for local ${stage} approval`, async (signal) => {
    try {
      await store.enqueue(scope, parsed.data);
      while (!signal.aborted) {
        const outcome = await store.outcome(scope, id);
        if (outcome.kind === "done") {
          const result = output.safeParse(outcome.result);
          if (!result.success) throw unavailable("The local client returned an invalid result.");
          return result.data;
        }
        if (outcome.kind === "revoked") throw unavailable("This local batch was revoked.");
        if (outcome.kind === "offline")
          throw unavailable(
            "No local approval or runner heartbeat arrived in time. Start a new batch to try again.",
          );
        await setTimeout(1_000, undefined, { signal });
      }
      signal.throwIfAborted();
      throw unavailable("The local attempt was cancelled.");
    } catch (error) {
      if (signal.aborted || error instanceof ApplicationFailure) throw error;
      // Never copy a driver error (possibly including SQL parameters) into workflow history.
      // If cleanup also failed, let the stale worker lease expire before retrying with a new ID.
      throw ApplicationFailure.create({
        message: "Could not reach the local approval queue.",
        type: "LocalQueueFailure",
        nonRetryable: false,
        nextRetryDelay: "35 seconds",
      });
    } finally {
      await store.discard(id).catch(() => undefined);
    }
  });
}
