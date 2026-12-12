import { isRecord, shellQuote } from "../../../lib/util.js";
import {
  ensureSystemDeps,
  execChecked,
  nvmNodeInstallSnippet,
  retryInstall,
  uploadSkills,
} from "../agent-setup.js";
import type { McpServerConfig } from "../task-config.js";
import type { AgentRunContext } from "./pi-muse.js";

const CLAUDE_SETTINGS_DIR = "/tmp/claude-code-settings";

/** Runs Claude Code (`SelfBenchClaudeCode`) inside the task environment. */
export async function runClaudeCodeAgent(
  ctx: AgentRunContext,
  mcpServers: readonly McpServerConfig[] = [],
): Promise<void> {
  const version = typeof ctx.kwargs.version === "string" ? ctx.kwargs.version : undefined;
  await retryInstall(
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "procps"], ctx.signal);
      if (ctx.agentUser && ctx.agentUser !== "root") {
        await ctx.env
          .exec(
            `H="$(eval echo ~${shellQuote(ctx.agentUser)})"; mkdir -p "$H/.cache" && chown -R ${shellQuote(ctx.agentUser)} "$H/.cache"`,
            { user: "root" },
          )
          .catch(() => undefined);
      }
      const installCmd = [
        "set -euo pipefail;",
        "if command -v apk >/dev/null 2>&1; then",
        `  ${nvmNodeInstallSnippet()} && npm install -g @anthropic-ai/claude-code${version ? `@${version}` : ""};`,
        "else",
        `  curl -fsSL https://downloads.claude.ai/claude-code-releases/bootstrap.sh | bash -s --${version ? ` ${shellQuote(version)}` : ""};`,
        "fi &&",
        'export PATH="$HOME/.local/bin:$PATH" && claude --version',
      ].join(" ");
      await execChecked(ctx.env, installCmd, {
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        label: "install claude-code",
      });
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  const runEnv: Record<string, string> = {
    CLAUDE_CONFIG_DIR: "/logs/agent/sessions",
    FORCE_AUTO_BACKGROUND_TASKS: "1",
    ENABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    IS_SANDBOX: "1",
  };
  if (ctx.processEnv.ANTHROPIC_API_KEY) runEnv.ANTHROPIC_API_KEY = ctx.processEnv.ANTHROPIC_API_KEY;
  if (ctx.processEnv.ANTHROPIC_BASE_URL) {
    runEnv.ANTHROPIC_BASE_URL = ctx.processEnv.ANTHROPIC_BASE_URL;
  }
  if (ctx.model) {
    const resolvedModel = runEnv.ANTHROPIC_BASE_URL
      ? ctx.model
      : ctx.model.includes("/")
        ? ctx.model.slice(ctx.model.indexOf("/") + 1)
        : ctx.model;
    runEnv.ANTHROPIC_MODEL = resolvedModel;
    if (runEnv.ANTHROPIC_BASE_URL) {
      runEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = resolvedModel;
      runEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = resolvedModel;
      runEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = resolvedModel;
      runEnv.CLAUDE_CODE_SUBAGENT_MODEL = resolvedModel;
    }
  }
  if (typeof ctx.kwargs.subagent_model === "string") {
    runEnv.CLAUDE_CODE_SUBAGENT_MODEL = ctx.kwargs.subagent_model;
    runEnv.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = "1";
  }
  if (typeof ctx.kwargs.max_thinking_tokens === "number") {
    runEnv.MAX_THINKING_TOKENS = String(ctx.kwargs.max_thinking_tokens);
  }

  await execChecked(
    ctx.env,
    "mkdir -p /logs/agent/sessions/debug /logs/agent/sessions/projects/-app /logs/agent/sessions/shell-snapshots /logs/agent/sessions/statsig /logs/agent/sessions/todos /logs/agent/sessions/skills",
    { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
  );

  if (ctx.skills.length > 0) {
    await uploadSkills(ctx.env, ctx.skills, "/logs/agent/sessions/skills");
  }
  if (mcpServers.length > 0) {
    const servers: Record<string, unknown> = {};
    for (const s of mcpServers) {
      servers[s.name] =
        s.transport === "stdio"
          ? { type: "stdio", command: s.command ?? "", args: [...(s.args ?? [])] }
          : { type: s.transport === "streamable-http" ? "http" : s.transport, url: s.url ?? "" };
    }
    await ctx.env.writeFile(
      "/logs/agent/sessions/.claude.json",
      JSON.stringify({ mcpServers: servers }, null, 2),
    );
  }

  const cliFlags: string[] = ["--permission-mode=bypassPermissions"];
  if (isRecord(ctx.kwargs.config)) {
    await ctx.env.writeFile(
      `${CLAUDE_SETTINGS_DIR}/settings.json`,
      JSON.stringify(ctx.kwargs.config, null, 2),
    );
    cliFlags.push("--settings", `${CLAUDE_SETTINGS_DIR}/settings.json`);
  }
  if (typeof ctx.kwargs.reasoning_effort === "string") {
    cliFlags.push("--effort", ctx.kwargs.reasoning_effort);
  }
  if (typeof ctx.kwargs.max_turns === "number") {
    cliFlags.push("--max-turns", String(ctx.kwargs.max_turns));
  }
  if (typeof ctx.kwargs.thinking_display === "string") {
    cliFlags.push("--thinking-display", ctx.kwargs.thinking_display);
  }
  if (typeof ctx.kwargs.max_budget_usd === "string") {
    cliFlags.push("--max-budget-usd", ctx.kwargs.max_budget_usd);
  }
  const appendedPrompts = [
    typeof ctx.kwargs.append_system_prompt === "string"
      ? ctx.kwargs.append_system_prompt
      : undefined,
    typeof ctx.kwargs.subagent_prompt === "string" ? ctx.kwargs.subagent_prompt : undefined,
  ].filter((p): p is string => !!p);
  if (appendedPrompts.length > 0) {
    cliFlags.push("--append-system-prompt", appendedPrompts.join("\n\n"));
  }

  await ctx.env.writeFile("/tmp/claude-instruction.txt", ctx.instruction);
  try {
    await execChecked(
      ctx.env,
      `export PATH="$HOME/.local/bin:$PATH"; claude --verbose --output-format=stream-json ${cliFlags.map(shellQuote).join(" ")} --print < /tmp/claude-instruction.txt 2>&1 | tee /logs/agent/claude-code.txt`,
      {
        env: runEnv,
        timeoutMs: ctx.timeoutMs,
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
        label: "claude-code",
      },
    );
  } finally {
    await ctx.env
      .exec(`rm -rf /tmp/claude-instruction.txt ${CLAUDE_SETTINGS_DIR}`, {
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
      })
      .catch(() => undefined);
  }
}
