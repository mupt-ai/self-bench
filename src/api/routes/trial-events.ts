import { sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { gatewayRequests as calls } from "../../db/gateway-schema.js";
import { scopedRun } from "../../evaluation/scoped-runs.js";
import { evaluationPrefix, requireEvaluations } from "../../evaluation/store.js";
import { EVENT_FILE, type TrialEvents, trialEvents } from "../../evaluation/trials/events.js";
import { gatewayTrialTag } from "../../evaluation/trials/gateway.js";
import { sendJson } from "../http.js";
import type { ScopedRequest } from "./evaluation-scope.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

/** Only solver calls. Never expose credentials, tags, request ids, or prompts. */
async function requests(db: Database, orgId: number, trial: string, offset: number, limit: number) {
  return db
    .select({
      model: calls.model,
      recordedAt: calls.createdAt,
      status: calls.status,
      input: calls.inputTokens,
      output: calls.outputTokens,
      cacheRead: calls.cacheReadTokens,
      cacheWrite: calls.cacheWriteTokens,
      costUsd: calls.costUsd,
      costSource: calls.costSource,
    })
    .from(calls)
    .where(
      sql`${calls.orgId} = ${orgId} and ${calls.tags}->>'trial' = ${trial} and ${calls.tags}->>'judge' is null`,
    )
    .orderBy(calls.createdAt, calls.requestId)
    .offset(offset)
    .limit(limit);
}

export async function trialEventsRoute(options: EvaluationRoutesOptions, scoped: ScopedRequest) {
  const index = Number(scoped.action?.split("/")[1]);
  const { request, response, url, section, id, owner, dataset } = scoped;
  response.setHeader("cache-control", "no-store");
  if (request.method !== "GET") return sendJson(response, 405, { error: "Method not allowed" });
  const missing = () => sendJson(response, 404, { error: "Trial not found" });
  if (id || !section || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(section))
    return missing();
  const params = url.searchParams;
  const start = params.get("offset") ?? "0";
  const size = params.get("limit") ?? "100";
  const offset = Number(start);
  const limit = Number(size);
  const stream = params.get("stream") ?? "trace";
  if (
    !/^\d{1,9}$/.test(start) ||
    !/^\d{1,3}$/.test(size) ||
    limit < 1 ||
    limit > 500 ||
    !["trace", "gateway"].includes(stream)
  )
    return sendJson(response, 400, { error: "Invalid event page" });
  const run = await scopedRun(options.artifacts, owner.scope, dataset, section, false);
  const trial = run?.trials[index];
  if (!run || run.deletedAt || !trial) return missing();
  if (dataset.visible && !(await dataset.visible([run])).runs[0]?.trials.includes(trial))
    return missing();
  const page = (source: string, coverage: string, events: unknown[]) =>
    sendJson(response, 200, {
      source,
      coverage,
      events: events.slice(0, limit),
      ...(events.length > limit ? { nextOffset: offset + limit } : {}),
    });
  if (stream === "gateway") {
    if (!options.usageDb) return page("unavailable", "unknown", []);
    const events = await requests(
      options.usageDb,
      owner.orgId,
      gatewayTrialTag(run, index),
      offset,
      limit + 1,
    );
    return page("gateway", "unknown", events);
  }
  const read = async (name: string) => {
    if (!trial.artifacts.includes(name)) return;
    const bytes = await options.artifacts.getByKey(
      `${evaluationPrefix(run, run.id)}artifacts/${name}`,
    );
    return bytes && Buffer.from(bytes).toString();
  };
  const saved = await read(`${index}/${EVENT_FILE}`);
  let trace: TrialEvents;
  if (saved) trace = JSON.parse(saved);
  else {
    // Legacy artifacts can be a head or tail. Never infer full coverage from parse success.
    const files = new Map<string, string>();
    for (const name of trial.artifacts) {
      if (!name.startsWith(`${index}/`) || !/\/agent\/(trajectory\.json|pi\.txt)$/.test(name))
        continue;
      const text = await read(name);
      if (text) files.set(name, text);
    }
    trace = trialEvents(files, new Set());
    // A truncated ATIF head can be invalid JSON even when the trial kept display steps.
    // Those steps have no reliable timestamps and may omit the beginning of the trial.
    if (!trace.events.length) {
      const detail = await requireEvaluations(options.artifacts).getTrial(run, run.id, index, {
        includeOutput: true,
      });
      const tools = detail?.steps.flatMap((step) => step.tools) ?? [];
      if (tools.length) {
        const seen = new Map<string, number>();
        const events = tools.map(({ name, input }) => {
          const key = JSON.stringify([name, input]);
          const signature = seen.get(key) ?? seen.size;
          seen.set(key, signature);
          return { kind: "tool", tool: name, signature };
        });
        return page("steps", "partial", events.slice(offset, offset + limit + 1));
      }
    }
  }
  return page(trace.source, trace.coverage, trace.events.slice(offset, offset + limit + 1));
}
