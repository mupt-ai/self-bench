import { isCount as count, record } from "./output.js";
import { piMessages } from "./transcript.js";

export const EVENT_FILE = "events-v1.json";

interface TrialEvent {
  kind: "tool" | "usage";
  at?: string;
  tool?: string;
  path?: string;
  /** Equal within a trial for repeated tool names and serialized redacted arguments. */
  signature?: number;
  promptTokens?: number;
  outputTokens?: number;
}

export interface TrialEvents {
  source: "atif" | "pi" | "unavailable";
  /** Coverage of the recorded transcript only. The harness itself can omit actions. */
  coverage: "recorded" | "partial" | "unknown";
  events: TrialEvent[];
}

function time(value: unknown) {
  const ms = typeof value === "string" ? Date.parse(value) : count(value) ? value : NaN;
  return Number.isFinite(new Date(ms).getTime()) ? { at: new Date(ms).toISOString() } : {};
}

/** Project redacted transcripts before display clipping. Never retain commands, bodies or outputs. */
export function trialEvents(
  files: ReadonlyMap<string, string>,
  whole: ReadonlySet<string>,
): TrialEvents {
  const entries = [...files];
  const atif = entries.find(([name]) => name.endsWith("/trajectory.json"));
  const file = atif ?? entries.find(([name]) => name.endsWith("/pi.txt"));
  if (!file) return { source: "unavailable", coverage: "unknown", events: [] };
  const [name, text] = file;
  const result: TrialEvents = {
    source: atif ? "atif" : "pi",
    coverage: whole.has(name) ? "recorded" : "partial",
    events: [],
  };
  const signatures = new Map<string, number>();
  // Bound even a malformed agent log with many tiny events.
  const push = (event: TrialEvent) => {
    if (result.events.length >= 50000) result.coverage = "partial";
    else result.events.push(event);
  };
  function tool(raw: unknown, timestamp: unknown) {
    if (result.events.length >= 50000) {
      result.coverage = "partial";
      return;
    }
    const call = record(raw);
    const tool = call.function_name ?? call.name;
    if (typeof tool !== "string" || !tool || tool.length > 128) {
      result.coverage = "partial";
      return;
    }
    const args = record(call.arguments);
    const path = args.file_path ?? args.path ?? args.filePath;
    const key = JSON.stringify([tool, call.arguments]);
    const signature = signatures.get(key) ?? signatures.size;
    signatures.set(key, signature);
    push({
      kind: "tool",
      ...time(timestamp),
      tool,
      signature,
      ...(typeof path === "string" && path.length <= 1024 ? { path } : {}),
    });
  }
  function usage(prompt: unknown, output: unknown, timestamp: unknown) {
    if (count(prompt) || count(output))
      push({
        kind: "usage",
        ...time(timestamp),
        ...(count(prompt) ? { promptTokens: prompt } : {}),
        ...(count(output) ? { outputTokens: output } : {}),
      });
  }
  try {
    if (atif) {
      const trajectory = record(JSON.parse(text));
      const steps = trajectory.steps;
      const samples = record(trajectory.extra).token_samples;
      if (!Array.isArray(steps)) return { ...result, coverage: "partial" };
      let next = 0;
      for (let i = 0; i <= steps.length; i++) {
        while (Array.isArray(samples) && next < samples.length) {
          const sample = record(samples[next]);
          if (sample.afterStep !== i) break;
          usage(sample.prompt_tokens, sample.completion_tokens, sample.timestamp);
          next++;
        }
        if (i === steps.length) break;
        const raw = steps[i];
        const step = record(raw);
        if (!Object.keys(step).length) result.coverage = "partial";
        const metrics = record(step.metrics);
        usage(metrics.prompt_tokens, metrics.completion_tokens, step.timestamp);
        if (Array.isArray(step.tool_calls))
          for (const call of step.tool_calls) tool(call, step.timestamp);
        else if (step.tool_calls != null) result.coverage = "partial";
      }
      if (Array.isArray(samples) && next !== samples.length) result.coverage = "partial";
      if (
        record(trajectory.final_metrics).total_prompt_tokens &&
        !result.events.some((e) => e.promptTokens !== undefined)
      )
        result.coverage = "partial";
    } else {
      const { messages, complete } = piMessages(text);
      if (!complete) result.coverage = "partial";
      for (const message of messages) {
        if (message.role !== "assistant") continue;
        const m = record(message.usage);
        const prompt = count(m.input)
          ? m.input +
            (count(m.cacheRead) ? m.cacheRead : 0) +
            (count(m.cacheWrite) ? m.cacheWrite : 0)
          : undefined;
        usage(prompt, m.output, message.timestamp);
        if (Array.isArray(message.content))
          for (const block of message.content) {
            if (record(block).type === "toolCall") tool(block, message.timestamp);
          }
      }
    }
  } catch {
    result.coverage = "partial";
  }
  if (!result.events.length) result.coverage = "partial";
  return result;
}
