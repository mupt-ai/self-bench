import { shellQuote } from "../../../lib/util.js";
import { ensureSystemDeps, execChecked, retryInstall } from "../agent-setup.js";
import type { AgentRunContext } from "./pi-muse.js";

const MINI_SWE_PYTHON = "3.12";
const LITELLM_TIMEOUT_SEC = 3600;
const TERMINUS_DEFAULT_MAX_TURNS = 200;

/** Runs `mini-swe-agent` inside the task environment. */
export async function runMiniSweAgent(ctx: AgentRunContext): Promise<void> {
  const version = typeof ctx.kwargs.version === "string" ? ctx.kwargs.version : undefined;
  const spec = version ? `mini-swe-agent==${version}` : "mini-swe-agent";
  await retryInstall(
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "git"], ctx.signal);
      await execChecked(
        ctx.env,
        [
          "set -euo pipefail;",
          "if ! command -v uv >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh | sh; fi;",
          'if [ -f "$HOME/.local/bin/env" ]; then . "$HOME/.local/bin/env"; fi;',
          'export PATH="$HOME/.local/bin:$PATH";',
          `uv python install ${MINI_SWE_PYTHON} &&`,
          `uv tool install --python ${MINI_SWE_PYTHON} ${shellQuote(spec)} --with litellm --with orjson --with fastapi &&`,
          "mini-swe-agent --help >/dev/null",
        ].join(" "),
        {
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install mini-swe-agent",
        },
      );
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  if (!ctx.model || !ctx.model.includes("/")) {
    throw new Error("mini-swe-agent model name must be in the format provider/model_name");
  }
  const baseUrl = ctx.processEnv.OPENAI_BASE_URL?.trim() || ctx.processEnv.OPENAI_API_BASE?.trim();
  const apiKey = ctx.processEnv.OPENAI_API_KEY?.trim() || ctx.processEnv.MSWEA_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENAI_API_KEY or MSWEA_API_KEY is required for mini-swe-agent");

  const runEnv: Record<string, string> = {
    MSWEA_CONFIGURED: "true",
    MSWEA_COST_TRACKING: "ignore_errors",
    OPENAI_API_KEY: apiKey,
    MSWEA_API_KEY: apiKey,
    ...(baseUrl ? { OPENAI_BASE_URL: baseUrl, OPENAI_API_BASE: baseUrl } : {}),
  };

  const flags: string[] = [
    "--model",
    ctx.model,
    "--yolo",
    "--exit-immediately",
    "--output",
    "/logs/agent/mini-swe-agent.trajectory.json",
    "-c",
    `model.model_kwargs.timeout=${LITELLM_TIMEOUT_SEC}`,
  ];
  if (typeof ctx.kwargs.cost_limit === "number" || typeof ctx.kwargs.cost_limit === "string") {
    flags.push("--cost-limit", String(ctx.kwargs.cost_limit));
  }
  if (typeof ctx.kwargs.reasoning_effort === "string") {
    flags.push("-c", `model.model_kwargs.reasoning_effort=${ctx.kwargs.reasoning_effort}`);
  }
  if (typeof ctx.kwargs.max_tokens === "number") {
    flags.push("-c", `model.model_kwargs.max_tokens=${ctx.kwargs.max_tokens}`);
  }

  await execChecked(
    ctx.env,
    [
      'if [ -f "$HOME/.local/bin/env" ]; then . "$HOME/.local/bin/env"; fi;',
      'export PATH="$HOME/.local/bin:$PATH";',
      "mkdir -p /logs/agent;",
      `mini-swe-agent ${flags.map(shellQuote).join(" ")} --task ${shellQuote(ctx.instruction)} 2>&1 </dev/null | tee /logs/agent/mini-swe-agent.txt`,
    ].join(" "),
    {
      env: runEnv,
      timeoutMs: ctx.timeoutMs,
      ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
      label: "mini-swe-agent",
    },
  );
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

const TERMINUS_SYSTEM_PROMPT = `You are an AI assistant solving a task inside a Linux shell environment.
Respond ONLY with a single JSON object of the form:
{"analysis": "brief reasoning", "plan": "next step", "commands": [{"keystrokes": "shell command\\n", "duration": 2.0}], "task_complete": false}
Set "task_complete": true only when the task is completely finished and verified.`;

/**
 * Native TypeScript Terminus 2 agent loop: drives bash commands inside the sandbox
 * via the gateway's OpenAI Chat Completions API and writes ATIF `trajectory.json`.
 */
export async function runTerminus2Agent(ctx: AgentRunContext): Promise<void> {
  const baseUrl = ctx.processEnv.OPENAI_BASE_URL?.trim() || ctx.processEnv.OPENAI_API_BASE?.trim();
  const apiKey = ctx.processEnv.OPENAI_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    throw new Error("terminus-2 requires OPENAI_BASE_URL and OPENAI_API_KEY");
  }
  const model = ctx.model?.includes("/")
    ? ctx.model.slice(ctx.model.indexOf("/") + 1)
    : (ctx.model ?? "");
  const maxTurns =
    typeof ctx.kwargs.max_turns === "number" && ctx.kwargs.max_turns > 0
      ? ctx.kwargs.max_turns
      : TERMINUS_DEFAULT_MAX_TURNS;
  const temperature =
    typeof ctx.kwargs.temperature === "number" ? ctx.kwargs.temperature : undefined;

  const messages: ChatMessage[] = [
    { role: "system", content: TERMINUS_SYSTEM_PROMPT },
    { role: "user", content: ctx.instruction },
  ];
  const steps: Array<Record<string, unknown>> = [
    { step_id: 1, source: "system", message: TERMINUS_SYSTEM_PROMPT },
    { step_id: 2, source: "user", message: ctx.instruction },
  ];
  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  const deadline = Date.now() + ctx.timeoutMs;
  let stepId = 3;

  for (let turn = 0; turn < maxTurns; turn += 1) {
    ctx.signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("AgentTimeoutError: terminus-2 timed out");
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(typeof ctx.kwargs.reasoning_effort === "string"
          ? { reasoning_effort: ctx.kwargs.reasoning_effort }
          : {}),
      }),
      signal: AbortSignal.any(
        [ctx.signal, AbortSignal.timeout(Math.max(1000, deadline - Date.now()))].filter(
          (s): s is AbortSignal => s !== undefined,
        ),
      ),
    });
    if (!response.ok) {
      throw new Error(
        `terminus-2 model request failed (${response.status}): ${await response.text()}`,
      );
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    const promptTokens = payload.usage?.prompt_tokens ?? 0;
    const completionTokens = payload.usage?.completion_tokens ?? 0;
    const cachedTokens = payload.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    totalPrompt += promptTokens;
    totalCompletion += completionTokens;
    totalCached += cachedTokens;
    messages.push({ role: "assistant", content });

    const parsed = parseTerminusJson(content);
    const toolCalls: Array<Record<string, unknown>> = [];
    const results: Array<Record<string, unknown>> = [];
    const outputs: string[] = [];

    for (const [idx, cmd] of parsed.commands.entries()) {
      const callId = `terminus_${stepId}_${idx + 1}`;
      const cleanCmd = cmd.replace(/\r?\n$/, "");
      toolCalls.push({
        tool_call_id: callId,
        function_name: "bash",
        arguments: { command: cleanCmd },
      });
      const remaining = Math.max(1000, deadline - Date.now());
      const res = await ctx.env.exec(cleanCmd, {
        timeoutMs: Math.min(remaining, 120_000),
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const combined = `${res.stdout}${res.stderr}`.slice(-16_000);
      results.push({ source_call_id: callId, content: combined });
      outputs.push(`$ ${cleanCmd}\n(exit ${res.exitCode})\n${combined}`);
    }

    steps.push({
      step_id: stepId,
      timestamp: new Date().toISOString(),
      source: "agent",
      model_name: ctx.model,
      message: parsed.analysis || content,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(results.length > 0 ? { observation: { results } } : {}),
      metrics: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        ...(cachedTokens > 0 ? { cached_tokens: cachedTokens } : {}),
      },
      llm_call_count: 1,
    });
    stepId += 1;

    if (parsed.taskComplete) break;
    messages.push({
      role: "user",
      content:
        outputs.length > 0
          ? outputs.join("\n\n")
          : "No commands executed. Continue or set task_complete: true.",
    });
  }

  const trajectory = {
    schema_version: "ATIF-v1.7",
    session_id: crypto.randomUUID(),
    agent: { name: "terminus-2", version: "native", model_name: ctx.model ?? model },
    steps,
    final_metrics: {
      total_prompt_tokens: totalPrompt,
      total_completion_tokens: totalCompletion,
      ...(totalCached > 0 ? { total_cached_tokens: totalCached } : {}),
      total_steps: steps.length,
    },
  };
  await ctx.env.writeFile("/logs/agent/trajectory.json", JSON.stringify(trajectory, null, 2));
}

function parseTerminusJson(raw: string): {
  analysis: string;
  commands: string[];
  taskComplete: boolean;
} {
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) return { analysis: raw, commands: [], taskComplete: false };
  try {
    const obj = JSON.parse(match[0]) as {
      analysis?: unknown;
      commands?: unknown;
      task_complete?: unknown;
    };
    const commands = Array.isArray(obj.commands)
      ? obj.commands
          .map((entry) => {
            if (typeof entry === "string") return entry;
            if (entry && typeof entry === "object" && "keystrokes" in entry) {
              return String((entry as { keystrokes?: unknown }).keystrokes ?? "");
            }
            return "";
          })
          .filter((cmd) => cmd.trim().length > 0)
      : [];
    return {
      analysis: typeof obj.analysis === "string" ? obj.analysis : "",
      commands,
      taskComplete: obj.task_complete === true,
    };
  } catch {
    return { analysis: raw, commands: [], taskComplete: false };
  }
}
