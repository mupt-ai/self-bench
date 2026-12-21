import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type EvaluationScope, sameScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { authorizeRegrade } from "../../evaluation/batches/private.js";
import { getEvaluation } from "../../evaluation/store.js";
import { importOutputSchema, importTrialOutput } from "../../evaluation/trials/import-output.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "publicUrl" | "vault">;

interface Context {
  scope: EvaluationScope;
  orgId: number;
  evaluationId: string;
  index: number;
  user: User;
  /** The caller's role in the organization that owns the run. */
  role: "admin" | "member";
}

/**
 * `PUT …/evaluations/<id>/trials/<index>/output`: gives a finished trial that never saved its
 * agent's output the files `{ files: { "app/feedback.md": text }, source }`, so a re-grade can read
 * them (importTrialOutput). Only an organization admin, in the app or with a write key, may.
 */
export async function importOutputRoute(
  options: Options,
  request: IncomingMessage,
  response: ServerResponse,
  context: Context,
): Promise<void> {
  const { user, scope } = context;
  if (request.method !== "PUT") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (!trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  if (context.role !== "admin") {
    sendJson(response, 403, { error: "Only an organization admin can import a trial's output." });
    return;
  }
  let body: z.infer<typeof importOutputSchema>;
  try {
    body = importOutputSchema.parse(
      JSON.parse((await readBody(request, 8 * 1024 * 1024)).toString()),
    );
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      sendJson(response, 400, {
        error: "Send JSON with files (path to text) and a short source label",
      });
      return;
    }
    throw error;
  }
  try {
    const run = await getEvaluation(options.artifacts, scope, context.evaluationId, {
      includeOutput: false,
    });
    if (!run || run.deletedAt) throw new HttpError(404, "Evaluation not found");
    // The re-grade that follows calls a private judge on its owner's plan, so only its owner may
    // prepare one. The batch's reservation names the judge now; the run keeps what it started with.
    const batch = run.batchId ? await options.vault?.batches.find(run.batchId) : undefined;
    const reserved =
      batch && sameScope(batch.scope, scope) && batch.orgId === context.orgId
        ? batch.inputs.find((entry) => entry.id === run.id)
        : undefined;
    authorizeRegrade(reserved ?? run, user);
    const saved = await importTrialOutput(
      options.artifacts,
      scope,
      run.id,
      context.index,
      body,
      user.login,
    );
    sendJson(response, saved.outcome === "imported" ? 201 : 200, {
      id: run.id,
      trial: context.index,
      unchanged: saved.outcome === "unchanged",
      importedOutput: saved.importedOutput,
    });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    sendJson(response, error.status, { error: error.message });
  }
}
