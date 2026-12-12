import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../lib/util.js";
import type { AgentMetrics } from "./trajectories.js";

export type FileFinder = (root: string, predicate: (rel: string) => boolean) => Promise<string[]>;
export type AtifWriter = (
  agentLogsDir: string,
  name: string,
  modelName: string | undefined,
  steps: readonly Record<string, unknown>[],
  totals: { totalPrompt: number; totalCompletion: number; totalCached: number; cost?: number },
) => Promise<void>;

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

export async function convertClaudeSessions(
  agentLogsDir: string,
  findFiles: FileFinder,
  writeAtif: AtifWriter,
  modelName?: string,
): Promise<AgentMetrics> {
  const files = await findFiles(
    join(agentLogsDir, "sessions", "projects"),
    (rel) => rel.endsWith(".jsonl") && !rel.split("/").includes("subagents"),
  );
  if (files.length === 0) return {};
  const rows = parseJsonl(await readFile(files[0] ?? "", "utf8").catch(() => ""));
  const toolResults = new Map<string, string>();
  for (const row of rows) {
    if (row.type !== "user" || !isRecord(row.message) || !Array.isArray(row.message.content)) {
      continue;
    }
    for (const block of row.message.content) {
      if (
        isRecord(block) &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        toolResults.set(
          block.tool_use_id,
          typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
        );
      }
    }
  }
  const steps: Array<Record<string, unknown>> = [];
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  for (const row of rows) {
    if (!isRecord(row.message)) continue;
    const content = row.message.content;
    if (row.type === "user" && typeof content === "string") {
      steps.push({
        step_id: steps.length + 1,
        timestamp: row.timestamp,
        source: "user",
        message: content,
      });
      continue;
    }
    if (row.type !== "assistant") continue;
    const usage = isRecord(row.message.usage) ? row.message.usage : {};
    const input = Number(usage.input_tokens ?? 0) || 0;
    const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
    const cacheWrite = Number(usage.cache_creation_input_tokens ?? 0) || 0;
    const output = Number(usage.output_tokens ?? 0) || 0;
    totalPrompt += input + cacheRead + cacheWrite;
    totalCompletion += output;
    totalCached += cacheRead;
    const texts: string[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const results: Array<Record<string, unknown>> = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        else if (block.type === "tool_use" && typeof block.id === "string") {
          calls.push({
            tool_call_id: block.id,
            function_name: String(block.name ?? "tool"),
            arguments: isRecord(block.input) ? block.input : {},
          });
          if (toolResults.has(block.id)) {
            results.push({ source_call_id: block.id, content: toolResults.get(block.id) });
          }
        }
      }
    }
    steps.push({
      step_id: steps.length + 1,
      timestamp: row.timestamp,
      source: "agent",
      message: texts.join("\n"),
      model_name: String(row.message.model ?? modelName ?? ""),
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
      ...(results.length > 0 ? { observation: { results } } : {}),
      metrics: {
        prompt_tokens: input + cacheRead + cacheWrite,
        completion_tokens: output,
        cached_tokens: cacheRead,
      },
    });
  }
  await writeAtif(agentLogsDir, "claude-code", modelName, steps, {
    totalPrompt,
    totalCompletion,
    totalCached,
  });
  return {
    n_input_tokens: totalPrompt,
    n_output_tokens: totalCompletion,
    n_cache_tokens: totalCached,
  };
}

export async function convertMiniSweTrajectory(
  agentLogsDir: string,
  writeAtif: AtifWriter,
): Promise<AgentMetrics> {
  const raw = await readFile(join(agentLogsDir, "mini-swe-agent.trajectory.json"), "utf8").catch(
    () => "",
  );
  if (!raw) return {};
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const info = isRecord(parsed.info) ? parsed.info : {};
  const stats = isRecord(info.model_stats) ? info.model_stats : {};
  const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(isRecord) : [];
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  const steps: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    const extra = isRecord(msg.extra) ? msg.extra : {};
    const resp = isRecord(extra.response) ? extra.response : {};
    const usage = isRecord(resp.usage) ? resp.usage : isRecord(msg.usage) ? msg.usage : {};
    totalPrompt += Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    totalCompletion += Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    totalCached += Number(details.cached_tokens ?? 0) || 0;
    const role = String(msg.role ?? "agent");
    steps.push({
      step_id: steps.length + 1,
      source: role === "assistant" ? "agent" : role === "system" ? "system" : "user",
      message: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
    });
  }
  const cost = Number(stats.instance_cost ?? 0) || 0;
  await writeAtif(agentLogsDir, "mini-swe-agent", undefined, steps, {
    totalPrompt,
    totalCompletion,
    totalCached,
    ...(cost > 0 ? { cost } : {}),
  });
  return {
    n_input_tokens: totalPrompt,
    n_output_tokens: totalCompletion,
    n_cache_tokens: totalCached,
    cost_usd: cost > 0 ? cost : null,
  };
}
