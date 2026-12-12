import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../lib/util.js";
import type { AgentMetrics } from "./trajectories.js";

function parseJsonl(text: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isRecord(parsed)) rows.push(parsed);
    } catch {}
  }
  return rows;
}

/** Converts Muse Code session logs to ATIF (port of `harbor_muse.py:muse_trajectory`). */
export function buildMuseTrajectory(
  mainText: string,
  subagentTexts: readonly string[],
  agent: { name: string; version: string; model_name?: string },
): Record<string, unknown> {
  const unpack = (text: string): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [];
    for (const row of parseJsonl(text)) {
      if (Array.isArray(row.children)) {
        for (const child of row.children) {
          if (isRecord(child) && typeof child.record_json === "string") {
            try {
              const inner = JSON.parse(child.record_json);
              if (isRecord(inner)) out.push(inner);
            } catch {}
          }
        }
      } else {
        out.push(row);
      }
    }
    return out;
  };
  const eventsOf = (records: readonly Record<string, unknown>[]) =>
    records
      .filter(
        (r) =>
          r.payload_type === "runtime.session" &&
          isRecord(r.payload) &&
          r.payload.kind === "run" &&
          isRecord(r.payload.event),
      )
      .map((r) => (r.payload as { event: Record<string, unknown> }).event);
  const metricsOf = (usage: Record<string, unknown>) => ({
    prompt_tokens: Number(usage.input_tokens ?? 0) || 0,
    completion_tokens: Number(usage.output_tokens ?? 0) || 0,
    cached_tokens: Number(usage.cache_read_tokens ?? usage.cached_tokens ?? 0) || 0,
    extra: {
      cache_write_input_tokens: Number(usage.cache_write_tokens ?? 0) || 0,
      reasoning_tokens: Number(usage.reasoning_tokens ?? 0) || 0,
    },
  });

  const mainRecords = unpack(mainText);
  const steps: Array<Record<string, unknown>> = [];
  const responses = new Map<string, Record<string, unknown>>();
  let current: Record<string, unknown> | undefined;

  for (const r of mainRecords) {
    if (r.payload_type === "runtime.user_intent.accepted" && isRecord(r.payload)) {
      const blocks = Array.isArray(r.payload.refill_blocks) ? r.payload.refill_blocks : [];
      const text = blocks
        .filter((b) => isRecord(b) && b.kind === "text")
        .map((b) => String((b as { text?: unknown }).text ?? ""))
        .join("\n");
      steps.push({ source: "user", message: text });
      break;
    }
  }
  for (const ev of eventsOf(mainRecords)) {
    const kind = ev.kind;
    const responseId = typeof ev.response_id === "string" ? ev.response_id : "";
    const step = responseId ? responses.get(responseId) : undefined;
    if (kind === "model_response_created") {
      current = { source: "agent", message: "" };
      if (responseId) responses.set(responseId, current);
      steps.push(current);
    } else if (kind === "model_completed" && current) {
      current.model_name = ev.model;
      current.metrics = metricsOf(isRecord(ev.usage) ? ev.usage : {});
    } else if ((kind === "model_text" || kind === "assistant_message_committed") && step) {
      step.message = `${String(step.message ?? "")}${String(ev.text ?? "")}`;
    } else if (kind === "assistant_tool_calls_committed" && step && Array.isArray(ev.tool_calls)) {
      const calls = (step.tool_calls as Array<Record<string, unknown>> | undefined) ?? [];
      for (const tc of ev.tool_calls) {
        if (!isRecord(tc)) continue;
        let parsedArgs: Record<string, unknown> = {};
        if (typeof tc.args === "string") {
          try {
            const p = JSON.parse(tc.args);
            parsedArgs = isRecord(p) ? p : { raw: tc.args };
          } catch {
            parsedArgs = { raw: tc.args };
          }
        } else if (isRecord(tc.args)) {
          parsedArgs = tc.args;
        }
        calls.push({
          tool_call_id: String(tc.call_id ?? tc.tool_call_id ?? ""),
          function_name: String(tc.name ?? "tool"),
          arguments: parsedArgs,
        });
      }
      step.tool_calls = calls;
    } else if (kind === "tool_result_batch_committed" && current && Array.isArray(ev.results)) {
      const obs = (current.observation as
        | { results: Array<Record<string, unknown>> }
        | undefined) ?? {
        results: [],
      };
      for (const res of ev.results) {
        if (!isRecord(res)) continue;
        obs.results.push({
          source_call_id: String(res.tool_call_id ?? ""),
          content: String(res.text ?? res.output ?? ""),
        });
      }
      current.observation = obs;
    } else if (kind === "tool_call" && current) {
      const calls = (current.tool_calls as Array<Record<string, unknown>> | undefined) ?? [];
      calls.push({
        tool_call_id: String(ev.tool_call_id ?? ""),
        function_name: String(ev.tool_name ?? "tool"),
        arguments: isRecord(ev.args) ? ev.args : {},
      });
      current.tool_calls = calls;
    } else if (kind === "tool_result" && current) {
      const obs = (current.observation as
        | { results: Array<Record<string, unknown>> }
        | undefined) ?? {
        results: [],
      };
      obs.results.push({
        source_call_id: String(ev.tool_call_id ?? ""),
        content: String(ev.output ?? ""),
      });
      current.observation = obs;
    }
  }
  for (const sub of subagentTexts) {
    for (const ev of eventsOf(unpack(sub))) {
      if (ev.kind === "model_completed") {
        steps.push({
          source: "agent",
          message: "",
          model_name: ev.model,
          metrics: metricsOf(isRecord(ev.usage) ? ev.usage : {}),
        });
      }
    }
  }
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  const numbered = steps.map((s, i) => {
    const m = isRecord(s.metrics) ? s.metrics : undefined;
    if (m) {
      totalPrompt += Number(m.prompt_tokens ?? 0) || 0;
      totalCompletion += Number(m.completion_tokens ?? 0) || 0;
      totalCached += Number(m.cached_tokens ?? 0) || 0;
    }
    return { step_id: i + 1, ...s };
  });
  return {
    schema_version: "ATIF-v1.6",
    session_id: crypto.randomUUID(),
    agent,
    steps: numbered,
    final_metrics: {
      total_prompt_tokens: totalPrompt,
      total_completion_tokens: totalCompletion,
      total_cached_tokens: totalCached,
      total_steps: numbered.length,
    },
  };
}

export async function convertMuseSessions(
  agentLogsDir: string,
  findFiles: (root: string, predicate: (rel: string) => boolean) => Promise<string[]>,
  modelName?: string,
): Promise<AgentMetrics> {
  const logs = await findFiles(join(agentLogsDir, "sessions"), (rel) =>
    rel.endsWith("session.jsonl"),
  );
  const main = logs.filter((p) => !p.split("/").includes("subagent"));
  if (main.length !== 1 || !main[0]) return {};
  const mainText = await readFile(main[0], "utf8");
  const subTexts = await Promise.all(
    logs.filter((p) => p !== main[0]).map((p) => readFile(p, "utf8").catch(() => "")),
  );
  const trajectory = buildMuseTrajectory(mainText, subTexts, {
    name: "muse-code",
    version: "native",
    ...(modelName ? { model_name: modelName } : {}),
  });
  await writeFile(join(agentLogsDir, "trajectory.json"), JSON.stringify(trajectory, null, 2));
  const totals = isRecord(trajectory.final_metrics) ? trajectory.final_metrics : {};
  return {
    n_input_tokens: Number(totals.total_prompt_tokens ?? 0) || 0,
    n_cache_tokens: Number(totals.total_cached_tokens ?? 0) || 0,
    n_output_tokens: Number(totals.total_completion_tokens ?? 0) || 0,
  };
}
