import { stringify as stringifyToml } from "smol-toml";
import { isRecord, shellQuote } from "../../../lib/util.js";
import {
  ensureSystemDeps,
  execChecked,
  nvmNodeInstallSnippet,
  retryInstall,
  uploadSkills,
} from "../agent-setup.js";
import type { McpServerConfig } from "../task-config.js";
import { codexActions } from "./codex-actions.js";
import type { AgentRunContext } from "./pi-muse.js";

const CODEX_HOME = "/tmp/codex-home";
const CODEX_SECRETS = "/tmp/codex-secrets";
const CODEX_PROVIDER = "selfbench_gateway";
const OPENAI_GATEWAY_MODELS = "dari/model/openai/";
const SUBAGENT_REQUIRED_PROMPT =
  "You must do your planning, but move all implementation to subagents. " +
  "Spawn subagents, wait for its result, and use that result before finishing.";

function withSubagentPrompt(existing: string | undefined, prompt?: string): string | undefined {
  const addition = prompt === undefined ? SUBAGENT_REQUIRED_PROMPT : prompt.trim();
  if (existing && addition) return `${existing}\n\n${addition}`;
  return addition || existing;
}

/** Builds the effective `$CODEX_HOME/config.toml` object matching `GatewayCodex`. */
export function buildCodexConfig(options: {
  readonly baseConfig?: Record<string, unknown>;
  readonly model?: string;
  readonly openAiBaseUrl?: string;
  readonly webSearch?: string;
  readonly disableWebSearch?: boolean;
  readonly viewImage?: boolean;
  readonly subagentModel?: string;
  readonly subagentPrompt?: string;
  readonly mcpServers?: readonly McpServerConfig[];
}): Record<string, unknown> {
  const config: Record<string, unknown> = structuredClone(options.baseConfig ?? {});
  if (options.openAiBaseUrl) {
    config.openai_base_url = options.openAiBaseUrl;
    config.model_provider = CODEX_PROVIDER;
    const providers = isRecord(config.model_providers) ? { ...config.model_providers } : {};
    providers[CODEX_PROVIDER] = {
      name: "SelfBench Gateway",
      base_url: options.openAiBaseUrl,
      env_key: "OPENAI_API_KEY",
      wire_api: "responses",
      supports_websockets: false,
    };
    config.model_providers = providers;
    const model = (options.model ?? "").replace(/^openai\//, "");
    const models = [model, options.subagentModel ?? model];
    if (!models.every((name) => name.startsWith(OPENAI_GATEWAY_MODELS))) {
      config.web_search = "disabled";
    }
  }
  if (options.webSearch) {
    config.web_search = options.webSearch;
  } else if (options.disableWebSearch === true) {
    config.web_search = "disabled";
  }
  if (options.viewImage === false) {
    const features = isRecord(config.features) ? { ...config.features } : {};
    features.view_image = false;
    config.features = features;
  }
  if (options.subagentModel) {
    const agents = isRecord(config.agents) ? { ...config.agents } : {};
    agents.enabled = true;
    agents.default_subagent_model = options.subagentModel;
    config.agents = agents;
    const existing =
      typeof config.developer_instructions === "string" ? config.developer_instructions : undefined;
    const instructions = withSubagentPrompt(existing, options.subagentPrompt);
    if (instructions) config.developer_instructions = instructions;
  }
  if (options.mcpServers && options.mcpServers.length > 0) {
    const mcp = isRecord(config.mcp_servers) ? { ...config.mcp_servers } : {};
    for (const server of options.mcpServers) {
      mcp[server.name] =
        server.transport === "stdio"
          ? { command: server.command ?? "", args: [...(server.args ?? [])] }
          : { url: server.url ?? "" };
    }
    config.mcp_servers = mcp;
  }
  return config;
}

/** Only a terminal Codex transport error is an auth failure, never quoted tool output. */
function authFailure(stdout: string): boolean {
  // stderr is merged into the JSONL stream. Ignore trailing diagnostics, not the last turn.
  for (const line of stdout.split("\n").reverse()) {
    if (!line.includes("turn.")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === "turn.completed" || event.type === "turn.started") return false;
    if (event.type !== "turn.failed") continue;
    return (
      isRecord(event.error) &&
      typeof event.error.message === "string" &&
      /^unexpected status (401|403)\b/i.test(event.error.message)
    );
  }
  return false;
}

/** Runs Codex (`GatewayCodex`) inside the task environment. */
export async function runCodexAgent(
  ctx: AgentRunContext,
  mcpServers: readonly McpServerConfig[] = [],
): Promise<void> {
  const version = typeof ctx.kwargs.version === "string" ? ctx.kwargs.version : undefined;
  const spec = version ? `@openai/codex@${version}` : "@openai/codex@latest";
  await retryInstall(
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "ripgrep"], ctx.signal);
      await execChecked(
        ctx.env,
        `set -euo pipefail; ${nvmNodeInstallSnippet()} && npm install -g ${shellQuote(spec)} && codex --version`,
        {
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install codex",
        },
      );
      await ctx.env
        .exec(
          'if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; for bin in node codex; do P="$(command -v "$bin" 2>/dev/null || true)"; if [ -n "$P" ] && [ "$P" != "/usr/local/bin/$bin" ]; then ln -sf "$P" "/usr/local/bin/$bin"; fi; done',
          { user: "root" },
        )
        .catch(() => undefined);
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  if (!ctx.model) throw new Error("Codex requires a model name");
  const modelSlug = ctx.model.includes("/")
    ? ctx.model.slice(ctx.model.indexOf("/") + 1)
    : ctx.model;
  const openAiBaseUrl = ctx.processEnv.OPENAI_BASE_URL?.trim();
  const openAiKey = ctx.processEnv.OPENAI_API_KEY?.trim() ?? "";

  const subagentModel =
    typeof ctx.kwargs.subagent_model === "string" ? ctx.kwargs.subagent_model : undefined;
  const subagentPrompt =
    typeof ctx.kwargs.subagent_prompt === "string" ? ctx.kwargs.subagent_prompt : undefined;
  const baseConfig = isRecord(ctx.kwargs.config) ? ctx.kwargs.config : undefined;
  const effectiveConfig = buildCodexConfig({
    ...(baseConfig ? { baseConfig } : {}),
    model: ctx.model,
    ...(openAiBaseUrl ? { openAiBaseUrl } : {}),
    ...(typeof ctx.kwargs.web_search === "string" ? { webSearch: ctx.kwargs.web_search } : {}),
    ...(typeof ctx.kwargs.disable_web_search === "boolean"
      ? { disableWebSearch: ctx.kwargs.disable_web_search }
      : {}),
    ...(typeof ctx.kwargs.view_image === "boolean" ? { viewImage: ctx.kwargs.view_image } : {}),
    ...(subagentModel ? { subagentModel } : {}),
    ...(subagentPrompt !== undefined ? { subagentPrompt } : {}),
    mcpServers,
  });

  await execChecked(
    ctx.env,
    `mkdir -p ${CODEX_HOME} ${CODEX_SECRETS} /logs/agent && chmod 700 ${CODEX_HOME} ${CODEX_SECRETS}`,
    { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
  );
  await ctx.env.writeFile(
    `${CODEX_SECRETS}/auth.json`,
    `${JSON.stringify({ OPENAI_API_KEY: openAiKey }, null, 2)}\n`,
  );
  await ctx.env.writeFile(`${CODEX_HOME}/config.toml`, stringifyToml(effectiveConfig));
  await execChecked(ctx.env, `ln -sf ${CODEX_SECRETS}/auth.json ${CODEX_HOME}/auth.json`, {
    ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
  });

  if (ctx.skills.length > 0) {
    await uploadSkills(ctx.env, ctx.skills, "/tmp/selfbench-skills");
    await execChecked(
      ctx.env,
      'mkdir -p "$HOME/.agents/skills" && cp -r /tmp/selfbench-skills/* "$HOME/.agents/skills/" 2>/dev/null || true',
      { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
    );
  }

  const cliFlags: string[] = [];
  if (typeof ctx.kwargs.reasoning_effort === "string") {
    cliFlags.push("-c", `model_reasoning_effort=${ctx.kwargs.reasoning_effort}`);
  }
  if (typeof ctx.kwargs.reasoning_summary === "string") {
    cliFlags.push("-c", `model_reasoning_summary=${ctx.kwargs.reasoning_summary}`);
  }
  if (typeof ctx.kwargs.web_search === "string") {
    cliFlags.push("-c", `web_search=${ctx.kwargs.web_search}`);
  }
  const flagStr = cliFlags.map(shellQuote).join(" ");

  const runEnv: Record<string, string> = {
    CODEX_HOME,
    OPENAI_API_KEY: openAiKey,
    ...(openAiBaseUrl ? { OPENAI_BASE_URL: openAiBaseUrl } : {}),
  };

  const feed = ctx.onAction && codexActions(ctx.onAction);
  try {
    const result = await execChecked(
      ctx.env,
      [
        "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi;",
        "set -o pipefail;",
        "codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check",
        `--model ${shellQuote(modelSlug)} --json --enable unified_exec`,
        flagStr,
        `-- ${shellQuote(ctx.instruction)}`,
        "2>&1 </dev/null | tee /logs/agent/codex.txt",
      ]
        .filter(Boolean)
        .join(" "),
      {
        env: runEnv,
        timeoutMs: ctx.timeoutMs,
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        onOutput: (stream, chunk) => {
          if (stream === "stdout") feed?.(chunk);
          ctx.onOutput?.(stream, chunk);
        },
        allowFailure: true,
      },
    );
    if (result.exitCode !== 0) {
      if (authFailure(result.stdout)) throw new Error("Codex provider authentication failed");
      const detail = (result.stderr || result.stdout).trim().slice(-2000);
      throw new Error(`codex exited ${result.exitCode}${detail ? `: ${detail}` : ""}`);
    }
  } finally {
    await ctx.env
      .exec(
        `if [ -d ${CODEX_HOME}/sessions ]; then rm -rf /logs/agent/sessions && cp -R ${CODEX_HOME}/sessions /logs/agent/sessions; fi; rm -rf ${CODEX_SECRETS} ${CODEX_HOME}`,
        { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
      )
      .catch(() => undefined);
  }
}
