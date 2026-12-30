import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/util.js";
import { convertMuseSessions } from "./muse-trajectory.js";
import { convertClaudeSessions, convertMiniSweTrajectory } from "./session-trajectories.js";

export interface AgentMetrics {
  n_input_tokens?: number;
  n_cache_tokens?: number;
  n_output_tokens?: number;
  cost_usd?: number | null;
}

/**
 * Post-processes downloaded `/logs/agent` files to generate ATIF `trajectory.json`
 * (for Codex, Claude Code, Muse Code, and Mini-SWE-Agent) and returns token/cost metrics.
 */
export async function finalizeAgentLogs(
  agentName: string,
  agentLogsDir: string,
  modelName?: string,
): Promise<AgentMetrics> {
  if (
    agentName === "pi" ||
    agentName === "harbor_gateway:GatewayPi" ||
    agentName === "harbor_agents:DariPi"
  ) {
    return await parsePiMetrics(join(agentLogsDir, "pi.txt"));
  }
  if (agentName === "codex" || agentName === "harbor_gateway:GatewayCodex") {
    return await convertCodexSessions(agentLogsDir, modelName);
  }
  if (agentName === "claude-code" || agentName === "harbor_gateway:SelfBenchClaudeCode") {
    return await convertClaudeSessions(agentLogsDir, findFiles, writeAtifTrajectory, modelName);
  }
  if (agentName === "muse-code" || agentName === "harbor_muse:SelfBenchMuseCode") {
    return await convertMuseSessions(agentLogsDir, findFiles, modelName);
  }
  if (agentName === "mini-swe-agent") {
    return await convertMiniSweTrajectory(agentLogsDir, writeAtifTrajectory);
  }
  return {};
}

async function findFiles(root: string, predicate: (rel: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile() && predicate(rel)) found.push(full);
    }
  };
  await walk(root, "");
  return found.sort();
}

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

async function parsePiMetrics(piTxtPath: string): Promise<AgentMetrics> {
  const raw = await readFile(piTxtPath, "utf8").catch(() => "");
  if (!raw) return {};
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cost = 0;
  for (const event of parseJsonl(raw)) {
    if (event.type !== "message_end") continue;
    const msg = isRecord(event.message) ? event.message : {};
    if (msg.role !== "assistant") continue;
    const usage = isRecord(msg.usage) ? msg.usage : {};
    input += Number(usage.input ?? 0) || 0;
    output += Number(usage.output ?? 0) || 0;
    cacheRead += Number(usage.cacheRead ?? 0) || 0;
    const costObj = isRecord(usage.cost) ? usage.cost : {};
    cost += Number(costObj.total ?? 0) || 0;
  }
  return {
    n_input_tokens: input + cacheRead,
    n_output_tokens: output,
    n_cache_tokens: cacheRead,
    cost_usd: cost > 0 ? cost : null,
  };
}

/** Identifies the parent Codex rollout (excluding subagent sessions), matching `GatewayCodex`. */
export function isParentCodexRollout(rows: readonly Record<string, unknown>[]): boolean {
  for (const row of rows) {
    if (row.type !== "session_meta") continue;
    const payload = isRecord(row.payload) ? row.payload : {};
    const source = payload.source;
    if (isRecord(source) && "subagent" in source) return false;
    return true;
  }
  return true;
}

async function convertCodexSessions(
  agentLogsDir: string,
  modelName?: string,
): Promise<AgentMetrics> {
  const files = await findFiles(join(agentLogsDir, "sessions"), (rel) => rel.endsWith(".jsonl"));
  if (files.length === 0) return {};
  let chosenRows: Array<Record<string, unknown>> = [];
  for (const file of [...files].reverse()) {
    const rows = parseJsonl(await readFile(file, "utf8").catch(() => ""));
    if (isParentCodexRollout(rows)) {
      chosenRows = rows;
      break;
    }
  }
  if (chosenRows.length === 0) {
    chosenRows = parseJsonl(await readFile(files[0] ?? "", "utf8").catch(() => ""));
  }
  const steps: Array<Record<string, unknown>> = [];
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  let previousUsage: Record<string, unknown> | undefined;
  const samples: Record<string, unknown>[] = [];
  const callOutputs = new Map<string, string>();
  for (const row of chosenRows) {
    if (row.type !== "response_item") continue;
    const payload = isRecord(row.payload) ? row.payload : {};
    if (
      (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") &&
      typeof payload.call_id === "string"
    ) {
      callOutputs.set(payload.call_id, String(payload.output ?? ""));
    }
  }
  for (const row of chosenRows) {
    if (row.type === "event_msg") {
      const payload = isRecord(row.payload) ? row.payload : {};
      if (payload.type === "token_count" && isRecord(payload.info)) {
        const last = isRecord(payload.info.last_token_usage) ? payload.info.last_token_usage : {};
        if (last.input_tokens == null && last.output_tokens == null) continue;
        // Rate-limit updates repeat the previous response. Equal per-call usage alone
        // cannot distinguish a duplicate from two equally sized responses.
        const total = payload.info.total_token_usage;
        const cumulative = isRecord(total) && Object.keys(total).length ? total : undefined;
        if (cumulative && isDeepStrictEqual(cumulative, previousUsage)) continue;
        previousUsage = cumulative;
        // Token observations are separate from tool calls and messages. Keep their position
        // without manufacturing transcript steps or consuming the display step budget.
        samples.push({
          afterStep: steps.length,
          timestamp: row.timestamp,
          prompt_tokens: last.input_tokens,
          completion_tokens: last.output_tokens,
        });
        totalPrompt += Number(last.input_tokens ?? 0) || 0;
        totalCompletion += Number(last.output_tokens ?? 0) || 0;
        totalCached += Number(last.cached_input_tokens ?? 0) || 0;
      }
      continue;
    }
    if (row.type !== "response_item") continue;
    const payload = isRecord(row.payload) ? row.payload : {};
    if (payload.type === "message") {
      const role = String(payload.role ?? "user");
      const content = Array.isArray(payload.content)
        ? payload.content
            .map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : ""))
            .join("")
        : "";
      steps.push({
        step_id: steps.length + 1,
        timestamp: row.timestamp,
        source: role === "assistant" ? "agent" : role === "user" ? "user" : "system",
        message: content,
        ...(role === "assistant" && modelName ? { model_name: modelName } : {}),
      });
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const callId = String(payload.call_id ?? `call_${steps.length + 1}`);
      const rawArgs = payload.arguments ?? payload.input ?? "{}";
      let args: Record<string, unknown> = {};
      if (typeof rawArgs === "string") {
        try {
          const p = JSON.parse(rawArgs);
          args = isRecord(p) ? p : { input: rawArgs };
        } catch {
          args = { input: rawArgs };
        }
      } else if (isRecord(rawArgs)) {
        args = rawArgs;
      }
      steps.push({
        step_id: steps.length + 1,
        timestamp: row.timestamp,
        source: "agent",
        message: "",
        ...(modelName ? { model_name: modelName } : {}),
        tool_calls: [
          { tool_call_id: callId, function_name: String(payload.name ?? "tool"), arguments: args },
        ],
        ...(callOutputs.has(callId)
          ? {
              observation: {
                results: [{ source_call_id: callId, content: callOutputs.get(callId) }],
              },
            }
          : {}),
      });
    }
  }
  await writeAtifTrajectory(
    agentLogsDir,
    "codex",
    modelName,
    steps,
    {
      totalPrompt,
      totalCompletion,
      totalCached,
    },
    samples,
  );
  return {
    n_input_tokens: totalPrompt,
    n_output_tokens: totalCompletion,
    n_cache_tokens: totalCached,
  };
}

async function writeAtifTrajectory(
  agentLogsDir: string,
  name: string,
  modelName: string | undefined,
  steps: readonly Record<string, unknown>[],
  totals: { totalPrompt: number; totalCompletion: number; totalCached: number; cost?: number },
  samples?: Record<string, unknown>[],
): Promise<void> {
  const trajectory = {
    schema_version: "ATIF-v1.7",
    session_id: crypto.randomUUID(),
    agent: { name, version: "native", ...(modelName ? { model_name: modelName } : {}) },
    steps,
    ...(samples?.length ? { extra: { token_samples: samples } } : {}),
    final_metrics: {
      total_prompt_tokens: totals.totalPrompt,
      total_completion_tokens: totals.totalCompletion,
      ...(totals.totalCached > 0 ? { total_cached_tokens: totals.totalCached } : {}),
      ...(totals.cost ? { total_cost_usd: totals.cost } : {}),
      total_steps: steps.length,
    },
  };
  await writeFile(join(agentLogsDir, "trajectory.json"), JSON.stringify(trajectory, null, 2));
}
