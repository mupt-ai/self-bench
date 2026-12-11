import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { listRuns } from "../../evaluation/run-list.js";
import { live } from "../../evaluation/store.js";
import {
  explanationModel,
  explanationSelectionSchema,
} from "../../evaluation/summaries/explanation-model.js";
import {
  failedAttempt,
  readTaskAudit,
  taskAttempts,
} from "../../evaluation/summaries/task-audit.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { trialTaskFiles } from "./trial-task.js";

const UNAVAILABLE = "Task audits are unavailable on this deployment.";
const taskSchema = z.object({ runId: z.string().min(1), taskId: z.string().min(1) }).strict();

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "vault" | "publicUrl" | "audit">;
interface Context {
  /** The repository's or benchmark's evaluations, and the org that owns them. */
  scope: EvaluationScope;
  orgId: number;
  user: User;
  env: NodeJS.ProcessEnv;
}

/**
 * `…/evaluations/audit`, for one task named by its batch and id (Audit Task in the app). GET tells
 * whether audits are offered, whether one is running, and the last audit; POST starts one through a
 * saved key and model, which is explicit consent to send the task's failures there.
 */
export async function auditTaskRoute(
  options: Options,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  { scope, orgId, user, env }: Context,
): Promise<void> {
  if (request.method === "POST" && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  const raw = request.method === "POST" ? (await readBody(request, 4_096)).toString() : undefined;
  let task: z.infer<typeof taskSchema>;
  let selection: z.infer<typeof explanationSelectionSchema> | undefined;
  try {
    if (raw !== undefined) {
      const { audit, ...named } = taskSchema
        .extend({ audit: explanationSelectionSchema })
        .parse(JSON.parse(raw));
      task = named;
      selection = audit;
    } else task = taskSchema.parse(Object.fromEntries(url.searchParams));
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      sendJson(response, 400, {
        error: "Name the task by its runId and taskId, and choose a model.",
      });
      return;
    }
    throw error;
  }
  const ref = { ...scope, ...task };
  if (request.method === "GET") {
    // Only the audit's own record and workflow: the page counts the task's failed attempts from
    // the results it already shows, so opening a task never reads every evaluation of the scope.
    const [{ audit, failure }, running] = await Promise.all([
      readTaskAudit(options.artifacts, ref),
      options.audit ? options.audit.state(ref).then((state) => state.running) : false,
    ]);
    sendJson(response, 200, {
      available: !!options.audit,
      running,
      ...(options.audit ? {} : { reason: UNAVAILABLE }),
      ...(audit ? { audit } : {}),
      ...(failure ? { failure } : {}),
    });
    return;
  }
  if (!options.audit || !selection) {
    sendJson(response, 409, { error: UNAVAILABLE });
    return;
  }
  const [runs, { running }] = await Promise.all([
    listRuns(options.artifacts, scope),
    options.audit.state(ref),
  ]);
  const attempts = taskAttempts((runs.runs ?? []).filter(live), task);
  if (!attempts.some(failedAttempt)) {
    sendJson(response, 409, {
      error: "No attempt failed this task, so there is nothing to audit.",
    });
    return;
  }
  if (running) {
    sendJson(response, 202, {});
    return;
  }
  let files: Awaited<ReturnType<typeof trialTaskFiles>>;
  for (const { run, index } of attempts) {
    files = await trialTaskFiles(options.artifacts, options.vault, { scope, orgId }, run, index);
    if (files) break;
  }
  if (!files) {
    sendJson(response, 409, {
      error: "This task's files were not recorded, so it can't be audited.",
    });
    return;
  }
  const credential = await options.vault?.credentials.find(orgId, selection.credentialId);
  try {
    if (!credential) throw new BadRequestError("The selected model API key is unavailable.");
    explanationModel(credential, selection.model, env);
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    throw error;
  }
  await options.audit.start({ ...ref, ...files, audit: { ...selection, orgId } });
  sendJson(response, 202, {});
}
