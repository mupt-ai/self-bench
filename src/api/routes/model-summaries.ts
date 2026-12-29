import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { MAX_SUMMARY_CONFIGURATIONS } from "../../contracts/model-summary-limit.js";
import type { User } from "../../db/users.js";
import { resultsReport } from "../../evaluation/results-report.js";
import { listEvaluations } from "../../evaluation/store.js";
import {
  explanationModel,
  explanationSelectionSchema,
} from "../../evaluation/summaries/explanation-model.js";
import {
  readModelSummaries,
  type SummaryTask,
  summarizable,
} from "../../evaluation/summaries/model-summary.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

const UNAVAILABLE = "Model summaries are unavailable on this deployment.";
const BUSY = "Summaries are already being written here. Try again once they finish.";

const requestSchema = z.strictObject({
  configurations: z.union([
    z.literal("top"),
    z.array(z.string().min(1).max(1_000)).min(1).max(MAX_SUMMARY_CONFIGURATIONS),
  ]),
  summary: explanationSelectionSchema,
});

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "vault" | "publicUrl" | "summarize">;
interface Context {
  /** The repository's or benchmark's evaluations, and the org that owns them. */
  scope: EvaluationScope;
  orgId: number;
  user: User;
  env: NodeJS.ProcessEnv;
  /** The tasks results count on: the repository's accepted tasks, or the benchmark's. */
  tasks(): Promise<SummaryTask[]>;
}

/**
 * `…/evaluations/summaries` (Model Summaries in the app). GET gives the scope's latest report, why
 * a later one gave none, and which configurations are being summarized; POST summarizes the
 * configurations it names together through a saved key and model, which is explicit consent to
 * send their results there.
 */
export async function modelSummariesRoute(
  options: Options,
  request: IncomingMessage,
  response: ServerResponse,
  { scope, orgId, user, env, tasks }: Context,
): Promise<void> {
  if (request.method === "GET") {
    const [{ report, failure }, running] = await Promise.all([
      readModelSummaries(options.artifacts, scope),
      options.summarize ? options.summarize.running(scope) : [],
    ]);
    sendJson(response, 200, {
      available: !!options.summarize,
      ...(options.summarize ? {} : { reason: UNAVAILABLE }),
      running,
      ...(report ? { report } : {}),
      ...(failure ? { failure } : {}),
    });
    return;
  }
  if (!trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  const raw = (await readBody(request, 64_000)).toString();
  let asked: z.infer<typeof requestSchema>;
  try {
    asked = requestSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      sendJson(response, 400, {
        error: `Choose up to ${MAX_SUMMARY_CONFIGURATIONS} configurations and a model.`,
      });
      return;
    }
    throw error;
  }
  if (!options.summarize) {
    sendJson(response, 409, { error: UNAVAILABLE });
    return;
  }
  if ((await options.summarize.running(scope)).length) {
    sendJson(response, 409, { error: BUSY });
    return;
  }
  const credential = await options.vault?.credentials.find(orgId, asked.summary.credentialId);
  try {
    if (!credential) throw new BadRequestError("The selected model API key is unavailable.");
    explanationModel(credential, asked.summary.model, env);
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    throw error;
  }
  const [runs, counted] = await Promise.all([listEvaluations(options.artifacts, scope), tasks()]);
  const settings = summarizable(runs, counted);
  const chosen =
    asked.configurations === "top"
      ? resultsReport(settings, counted)
          .configurations.slice(0, MAX_SUMMARY_CONFIGURATIONS)
          .map((row) => row.key)
      : asked.configurations;
  const configurations = [...new Set(chosen)].filter((key) => settings.has(key));
  if (!configurations.length) {
    sendJson(response, 409, {
      error: "None of the chosen configurations has a scored result on the accepted tasks.",
    });
    return;
  }
  const started = await options.summarize.start({
    ...scope,
    configurations,
    tasks: counted,
    summary: { ...asked.summary, orgId },
  });
  // Another request started first: its configurations, not these, are being summarized.
  if (!started) sendJson(response, 409, { error: BUSY });
  else sendJson(response, 202, { configurations });
}
