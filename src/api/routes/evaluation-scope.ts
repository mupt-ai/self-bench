import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { managedHarborEnvironment, managedOffer } from "../../contracts/config/managed.js";
import { evaluationTaskKey, hostedSandboxes } from "../../contracts/evaluation.js";
import { sameScope } from "../../contracts/evaluation-scope.js";
import { harborAgentOptions } from "../../contracts/harbor-agent-options.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { RunBatchRecord } from "../../db/run-batches.js";
import type { Org, User } from "../../db/users.js";
import {
  createRunBatch,
  dispatchRunBatch,
  type RunBatchOwner,
  runBatchSchema,
  runBatchStatus,
} from "../../evaluation/batches/create.js";
import { authorizeRetry, withSubscriptions } from "../../evaluation/batches/private.js";
import { runBatchProgress } from "../../evaluation/batches/progress.js";
import { cancelEvaluation, cancelRunBatch, deleteEvaluation } from "../../evaluation/cancel.js";
import type { EvaluationDataset } from "../../evaluation/dataset.js";
import { withRecordedModelLabel } from "../../evaluation/model-label.js";
import { listRuns } from "../../evaluation/run-list.js";
import { runScope, scopedRun, scopedRuns } from "../../evaluation/scoped-runs.js";
import { getEvaluation, live } from "../../evaluation/store.js";
import { catalogVersion, evaluationCatalog, withReferencePricing } from "../../gateway/catalog.js";
import { HttpError } from "../../lib/http-error.js";
import { track } from "../../lib/telemetry/posthog.js";
import { offeredSandboxes } from "../../sandbox/local-docker.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { auditTaskRoute } from "./audit-task.js";
import { docsReport } from "./docs-report.js";
import { sendArtifact } from "./evaluation-artifact.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { explainTask } from "./explain-task.js";
import { explainTrial } from "./explain-trial.js";
import { fillCostsRoute } from "./fill-costs.js";
import { importOutputRoute } from "./import-output.js";
import { modelSummariesRoute } from "./model-summaries.js";
import { purgeResultsRoute } from "./purge-results.js";
import { regradeEvaluation } from "./regrade.js";
import { resultsRoute } from "./results.js";
import { resumeEvaluationRoute } from "./resume-evaluation.js";
import { sendTrialActivity } from "./trial-activity.js";
import { trialEventsRoute } from "./trial-events.js";

const SECTIONS = new Set(
  "options catalog batches audit summaries results exports purge".split(" "),
);

/** Path under a repository or benchmark's evaluations: sections, runs, artifacts, and actions. */
export const EVALUATIONS_PATH =
  /^\/evaluations(?:\/(options|catalog|batches|audit|summaries|results|exports|purge|[a-f0-9-]{36}))?(?:\/(artifacts|[a-f0-9-]{36}))?(?:\/(resume|cancel|delete|explain|regrade|costs|download|revoke|trials\/\d{1,6}\/(?:output|events)))?$/;

/** A request under a repository's evaluations or a benchmark's. */
export interface ScopedRequest {
  request: IncomingMessage;
  url: URL;
  response: ServerResponse;
  user: User;
  owner: RunBatchOwner;
  tenant: Pick<Org, "id" | "login" | "role">;
  dataset: EvaluationDataset;
  section: string | undefined;
  id: string | undefined;
  action: string | undefined;
  properties?: Record<string, string>;
}

/** Serves one repository's or benchmark's evaluations (batches, audits, summaries, regrade, runs). */
export async function handleScopedEvaluations(
  options: EvaluationRoutesOptions,
  scoped: ScopedRequest,
): Promise<void> {
  const { request, url, response, user, owner, dataset, tenant, section, id, action } = scoped;
  const { artifacts } = options;
  const { scope, orgId } = owner;
  const env = options.env ?? process.env;
  const methods = ["GET", "POST"].includes(request.method ?? "");
  if (section === "results" && !id && action === "explain" && request.method === "POST") {
    await explainTask(options, scoped);
    return;
  }
  if (section === "audit" && !id && !action && methods) {
    await auditTaskRoute(options, request, url, response, { scope, orgId, user, env });
    request.resume();
    return;
  }
  if (section === "summaries" && !id && !action && methods) {
    await modelSummariesRoute(options, request, response, {
      scope,
      orgId,
      user,
      env,
      tasks: () => dataset.summaryTasks(),
    });
    request.resume();
    return;
  }
  if (section && !SECTIONS.has(section) && !id && action === "explain" && methods) {
    await explainTrial(options, request, url, response, {
      // A group's member run is explained where it lives, in its repository.
      scope: (await runScope(artifacts, scope, dataset, section)) ?? scope,
      orgId,
      evaluationId: section,
      user,
      env,
    });
    request.resume();
    return;
  }
  if (action?.endsWith("/events")) return trialEventsRoute(options, scoped);
  const importing = /^trials\/(\d+)\/output$/.exec(action ?? "");
  if (importing?.[1] && section && !SECTIONS.has(section) && !id) {
    await importOutputRoute(options, request, response, {
      scope,
      orgId,
      evaluationId: section,
      index: Number(importing[1]),
      user,
      role: tenant.role,
    });
    request.resume();
    return;
  }
  if (section === "purge" && !id && !action) {
    await purgeResultsRoute(options, request, url, response, { scope, orgId, dataset, user });
    request.resume();
    return;
  }
  if (section === "exports") {
    sendJson(response, 404, { error: "Not found" });
    request.resume();
    return;
  }
  if (section === "batches") {
    if (
      request.method !== "GET" &&
      (request.method !== "POST" || !trustedMutation(request, options.publicUrl, user))
    ) {
      sendJson(response, 403, { error: "Same-origin JSON request required" });
      return;
    }
    try {
      if (!options.vault) throw new RecordStoreError(503);
      const vault = options.vault;
      const resume = async (record: RunBatchRecord, message: string) => {
        authorizeRetry(record.inputs, user);
        let submissionError: string | undefined;
        try {
          await dispatchRunBatch(artifacts, record, options.start);
        } catch {
          submissionError = message;
        }
        sendJson(response, 202, {
          ...(await runBatchStatus(artifacts, record)),
          submissionError,
          // Every evaluation of a batch carries the same list (assertTasksFitSandbox).
          resourceWarnings: record.inputs[0]?.resourceWarnings ?? [],
        });
        return !submissionError;
      };
      if (request.method === "POST" && !id) {
        const body = JSON.parse((await readBody(request, 30_000)).toString());
        const draft = runBatchSchema.parse(body);
        const record = await createRunBatch(
          vault,
          dataset,
          artifacts,
          managedOffer(env),
          await withSubscriptions(owner, user, vault, env),
          draft,
          env,
        );
        const submitted = await resume(
          record,
          "Batch saved. Some submissions were not confirmed; resume safely using this batch.",
        );
        track(
          user,
          scope.repoId !== undefined ? "batch started" : "benchmark started",
          {
            tasks: new Set(
              record.inputs.flatMap((input) =>
                input.tasks.map((task) => evaluationTaskKey(task.runId, task.taskId)),
              ),
            ).size,
            ...scoped.properties,
            models: draft.models.length,
            harnesses: draft.models.reduce((sum, model) => sum + model.harnesses.length, 0),
            sandbox: draft.sandbox,
            // False when some runs were not confirmed; resuming submits them later.
            submitted,
          },
          tenant,
        );
      } else if (request.method === "GET" && !id) {
        const records = await vault.batches.listForScope(scope);
        // One read of the scope's run summaries serves every batch.
        const { runs = [] } = records.length ? await listRuns(artifacts, scope) : {};
        const byId = new Map(runs.map((run) => [run.id, run]));
        sendJson(response, 200, {
          batches: records.map((record) => runBatchProgress(record, byId)),
        });
      } else {
        const record = id ? await vault.batches.find(id) : undefined;
        if (!record || record.orgId !== tenant.id || !sameScope(record.scope, scope))
          sendJson(response, 404, { error: "Batch not found" });
        else if (request.method === "GET" && !action) {
          const batch = await runBatchStatus(artifacts, record);
          const report =
            url.searchParams.get("docs") === "true"
              ? await docsReport(batch, (run) => scopedRun(artifacts, scope, dataset, run, false))
              : batch;
          sendJson(response, 200, report);
        } else if (request.method === "POST" && action === "resume")
          await resume(record, "Submission not confirmed. Resume uses the same run IDs.");
        else if (request.method === "POST" && action === "cancel") {
          await cancelRunBatch(artifacts, record, user.login, options.stop);
          sendJson(response, 200, await runBatchStatus(artifacts, record));
        } else sendJson(response, 405, { error: "Method not allowed" });
      }
    } catch (error) {
      if (error instanceof HttpError) sendJson(response, error.status, { error: error.message });
      else if (error instanceof z.ZodError || error instanceof SyntaxError)
        sendJson(response, 400, { error: "Invalid selection or credential fields" });
      else throw error;
    }
    request.resume();
    return;
  }
  if (section && !SECTIONS.has(section) && !id && request.method === "POST") {
    const context = { scope, orgId, evaluationId: section, user };
    if (action === "regrade")
      await regradeEvaluation(options, request, response, { ...context, dataset });
    else if (action === "resume") await resumeEvaluationRoute(options, request, response, context);
    else if (action === "costs") await fillCostsRoute(options, request, response, context);
    else if (action === "cancel" || action === "delete") {
      const trusted = trustedMutation(request, options.publicUrl, user);
      const run = trusted
        ? await getEvaluation(artifacts, scope, section, { includeOutput: false })
        : undefined;
      if (!trusted) sendJson(response, 403, { error: "Same-origin JSON request required" });
      else if (!run || (action === "cancel" && run.deletedAt))
        sendJson(response, 404, { error: "Evaluation not found" });
      else if (action === "delete")
        sendJson(
          response,
          200,
          await deleteEvaluation(artifacts, scope, section, user.login, options.stop),
        );
      else {
        await cancelEvaluation(artifacts, scope, section, user.login, options.stop);
        sendJson(response, 200, await getEvaluation(artifacts, scope, section));
      }
    } else {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    request.resume();
    return;
  }
  if (request.method !== "GET" || action) {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (section === "results") {
    await resultsRoute(artifacts, url, response, scope, dataset);
  } else if (section === "catalog") {
    sendJson(response, 200, {
      version: catalogVersion,
      models: evaluationCatalog().map(withReferencePricing),
      sandboxes: offeredSandboxes(hostedSandboxes, env),
      customHosts: (env.SELFBENCH_CUSTOM_MODEL_HOSTS ?? "").split(",").filter(Boolean),
      managed: { ...managedOffer(env), sandbox: managedHarborEnvironment(env) === "modal" },
      harnessOptions: harborAgentOptions,
    });
  } else if (section === "options") {
    sendJson(response, 200, await dataset.options());
  } else if (section) {
    const activity = !id && url.searchParams.has("activity");
    const run = await scopedRun(artifacts, scope, dataset, section, !activity);
    if (activity) await sendTrialActivity(response, url, dataset, run);
    else if (!run) sendJson(response, 404, { error: "Evaluation not found" });
    else if (id === "artifacts") await sendArtifact(artifacts, run, url, response);
    else if (!id) sendJson(response, 200, withRecordedModelLabel(run));
    else sendJson(response, 404, { error: "Not found" });
  } else {
    const have = /^(?:W\/)?"([^"]+)"$/.exec(request.headers["if-none-match"] ?? "")?.[1];
    const listed = await scopedRuns(artifacts, scope, dataset, dataset.visible ? undefined : have);
    const visible = await dataset.visible?.(listed.runs ?? []);
    const tag = visible?.tag
      ? createHash("sha256").update(`${listed.tag}.${visible.tag}`).digest("base64url").slice(0, 27)
      : listed.tag;
    const runs = tag === have ? undefined : (visible?.runs ?? listed.runs);
    response.setHeader("etag", `"${tag}"`);
    if (runs) sendJson(response, 200, { runs: runs.filter(live).map(withRecordedModelLabel) });
    else response.writeHead(304).end();
  }
}
