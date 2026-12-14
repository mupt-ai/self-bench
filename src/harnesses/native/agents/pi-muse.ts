import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { TrialAction } from "../../../contracts/trial-activity.js";
import { isRecord, shellQuote } from "../../../lib/util.js";
import type { TaskEnvironment } from "../../../sandbox/task-env/types.js";
import { ensureSystemDeps, execChecked, retryInstall, uploadSkills } from "../agent-setup.js";

const CURRENT_PI_PACKAGE = "@earendil-works/pi-coding-agent";
const LEGACY_PI_PACKAGE = "@mariozechner/pi-coding-agent";
const DEFAULT_PI_VERSION = "0.84.0";
const PI_NODE_RELEASE = "22.24.0";
const PI_BIN_PATH = 'export PATH="$HOME/.local/share/selfbench/pi/bin:$PATH"';

/** Install official Node on glibc without a GitHub bootstrap or a shell startup file. */
function piNodeInstall(): string {
  return [
    'prefix="$HOME/.local/share/selfbench/pi";',
    "if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then",
    "  if ! command -v npm >/dev/null 2>&1; then apk add --no-cache nodejs npm; fi;",
    "else",
    '  case "$(uname -m)" in',
    "    x86_64) arch=x64; sha=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463;;",
    "    aarch64|arm64) arch=arm64; sha=c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85;;",
    '    *) echo "Unsupported architecture for Pi: $(uname -m)" >&2; exit 1;;',
    "  esac;",
    `  tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT;`,
    `  curl -fsSL --proto '=https' -o "$tmp/node.tar.gz" "https://nodejs.org/dist/v${PI_NODE_RELEASE}/node-v${PI_NODE_RELEASE}-linux-$arch.tar.gz";`,
    '  printf "%s  %s\\n" "$sha" "$tmp/node.tar.gz" | sha256sum -c -;',
    '  mkdir -p "$prefix";',
    '  tar -xzf "$tmp/node.tar.gz" --strip-components=1 -C "$prefix";',
    "fi;",
    PI_BIN_PATH,
  ].join(" ");
}
const REMOTE_PI_CONFIG_DIR = "/tmp/harbor-pi-agent";
const REMOTE_DARI_CAPTURE = "/logs/agent/dari_capture.cjs";
const REMOTE_DARI_BILLING = "/logs/agent/dari-billing.jsonl";

export interface AgentRunContext {
  readonly env: TaskEnvironment;
  readonly instruction: string;
  readonly model?: string;
  readonly kwargs: Readonly<Record<string, unknown>>;
  readonly skills: readonly string[];
  readonly processEnv: NodeJS.ProcessEnv;
  readonly agentUser?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onAction?: (action: TrialAction) => void;
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  readonly onLog?: (line: string) => void;
}

function piPackageName(version: string | undefined): string {
  if (!version) return CURRENT_PI_PACKAGE;
  const parts = version.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length >= 2 && (parts[0] ?? 0) === 0 && (parts[1] ?? 0) < 74) {
    return LEGACY_PI_PACKAGE;
  }
  return CURRENT_PI_PACKAGE;
}

function splitModel(model: string | undefined): { provider: string; modelId: string } {
  if (!model || !model.includes("/")) {
    throw new Error("Pi model name must be in the format provider/model_name");
  }
  const slash = model.indexOf("/");
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

function dariCaptureAssetPath(): string {
  // Packaged builds ship capture.cjs beside dist/harnesses/native/dari_capture.cjs;
  // source runs read directly from src/evaluation/cost/dari/capture.cjs.
  return fileURLToPath(new URL("../../../evaluation/cost/dari/capture.cjs", import.meta.url));
}

/** Runs Pi (`GatewayPi` or `DariPi`) inside the task environment. */
export async function runPiAgent(
  ctx: AgentRunContext,
  options: { readonly dariCapture?: boolean } = {},
): Promise<void> {
  const version = typeof ctx.kwargs.version === "string" ? ctx.kwargs.version : undefined;
  const pkg = piPackageName(version);
  const spec = `${pkg}@${version ?? DEFAULT_PI_VERSION}`;

  await retryInstall(
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "ca-certificates"], ctx.signal);
      await execChecked(
        ctx.env,
        `set -euo pipefail; ${piNodeInstall()} && npm install -g --prefix "$prefix" --ignore-scripts --engine-strict --no-audit --no-fund ${shellQuote(spec)} && pi --version`,
        {
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install pi",
        },
      );
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  const { provider: rawProvider, modelId } = splitModel(ctx.model);
  const baseUrl = ctx.processEnv.OPENAI_BASE_URL?.trim() || ctx.processEnv.OPENAI_API_BASE?.trim();
  const apiKey = ctx.processEnv.OPENAI_API_KEY?.trim();
  const modelApi =
    typeof ctx.kwargs.model_api === "string" ? ctx.kwargs.model_api.trim() : undefined;
  const runEnv: Record<string, string> = {};
  if (apiKey) runEnv.OPENAI_API_KEY = apiKey;
  if (baseUrl) runEnv.OPENAI_BASE_URL = baseUrl;

  let provider = rawProvider;
  let piEnvPrefix = "";
  if (baseUrl) {
    if (!modelApi) throw new Error("Pi custom endpoints require the model_api argument");
    if (!apiKey) throw new Error("Pi custom endpoints require OPENAI_API_KEY");
    const details = isRecord(ctx.kwargs.model_details) ? ctx.kwargs.model_details : {};
    const modelsJson = {
      providers: {
        "harbor-endpoint": {
          baseUrl,
          apiKey: "$OPENAI_API_KEY",
          api: modelApi,
          models: [{ id: modelId, ...details }],
        },
      },
    };
    await execChecked(
      ctx.env,
      `mkdir -p ${REMOTE_PI_CONFIG_DIR} && chmod 700 ${REMOTE_PI_CONFIG_DIR}`,
      { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
    );
    await ctx.env.writeFile(
      `${REMOTE_PI_CONFIG_DIR}/models.json`,
      `${JSON.stringify(modelsJson, null, 2)}\n`,
    );
    await execChecked(ctx.env, `chmod 600 ${REMOTE_PI_CONFIG_DIR}/models.json`, {
      ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
    });
    piEnvPrefix = `PI_CODING_AGENT_DIR=${shellQuote(REMOTE_PI_CONFIG_DIR)} `;
    provider = "harbor-endpoint";
  }

  const flags: string[] = [];
  if (options.dariCapture) {
    const captureCode = await readFile(dariCaptureAssetPath()).catch(async () =>
      readFile(fileURLToPath(new URL("../dari_capture.cjs", import.meta.url))),
    );
    await ctx.env.writeFile(REMOTE_DARI_CAPTURE, captureCode);
    await ctx.env.writeFile(REMOTE_DARI_BILLING, "");
    runEnv.SELFBENCH_DARI_BILLING_PATH = REMOTE_DARI_BILLING;
    flags.push("--extension", shellQuote(REMOTE_DARI_CAPTURE));
  }

  if (ctx.skills.length > 0) {
    await uploadSkills(ctx.env, ctx.skills, "/tmp/selfbench-skills");
    await execChecked(
      ctx.env,
      'mkdir -p "$HOME/.agents/skills" && cp -r /tmp/selfbench-skills/* "$HOME/.agents/skills/" 2>/dev/null || true',
      { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
    );
  }

  if (typeof ctx.kwargs.thinking === "string") {
    flags.push("--thinking", shellQuote(ctx.kwargs.thinking));
  }
  if (typeof ctx.kwargs.max_turns === "number") {
    flags.push("--max-turns", String(ctx.kwargs.max_turns));
  }
  const flagStr = flags.length > 0 ? `${flags.join(" ")} ` : "";

  await execChecked(
    ctx.env,
    [
      `${PI_BIN_PATH};`,
      "mkdir -p /logs/agent/pi/sessions;",
      `${piEnvPrefix}pi --print --mode json --session-dir /logs/agent/pi/sessions`,
      `--provider ${shellQuote(provider)} --model ${shellQuote(modelId)}`,
      `${flagStr}-- ${shellQuote(ctx.instruction)}`,
      `2>&1 </dev/null | grep -v '"type":"message_update"' | stdbuf -oL tee /logs/agent/pi.txt`,
    ].join(" "),
    {
      env: runEnv,
      timeoutMs: ctx.timeoutMs,
      ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
      label: "pi",
    },
  );
}

/** Runs Muse Code (`SelfBenchMuseCode`) inside the task environment. */
export async function runMuseCodeAgent(ctx: AgentRunContext): Promise<void> {
  const pathExport = 'export PATH="$HOME/.local/bin:$PATH"';
  await retryInstall(
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "ca-certificates"], ctx.signal);
      await execChecked(
        ctx.env,
        `set -euo pipefail; curl -fsSL https://dev.meta.ai/install.sh | MUSE_NO_MODIFY_PATH=1 bash && ${pathExport} && muse --version`,
        {
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install muse-code",
        },
      );
    },
    { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  const apiKey = ctx.processEnv.META_API_KEY?.trim();
  if (!apiKey) throw new Error("META_API_KEY is required for muse-code");

  const slug = ctx.model?.startsWith("meta/") ? ctx.model.slice(5) : ctx.model;
  const parts = [
    "muse exec",
    "--json",
    "--yolo",
    "--user-input-auto-resolve",
    "--contributor-mode off",
    "--prompt-file /tmp/muse-code-prompt.txt",
  ];
  if (slug) parts.push(`--model ${shellQuote(slug)}`);
  if (ctx.kwargs.disable_web_search !== false) parts.push("--disable-web-tools");
  if (typeof ctx.kwargs.reasoning_effort === "string") {
    parts.push(`--reasoning-effort ${shellQuote(ctx.kwargs.reasoning_effort)}`);
  }
  if (typeof ctx.kwargs.max_model_steps === "number") {
    parts.push(`--max-model-steps ${ctx.kwargs.max_model_steps}`);
  }
  if (typeof ctx.kwargs.base_url === "string") {
    parts.push(`--base-url ${shellQuote(ctx.kwargs.base_url)}`);
  }
  if (typeof ctx.kwargs.bearer_base_url === "string") {
    parts.push(
      `-c ${shellQuote(`endpoint_transport.base_url=${JSON.stringify(ctx.kwargs.bearer_base_url)}`)}`,
      `-c ${shellQuote('endpoint_transport.auth="bearer"')}`,
    );
  }

  const runEnv: Record<string, string> = {
    META_API_KEY: apiKey,
    MUSE_NO_AUTO_UPDATE: "1",
  };
  await ctx.env.writeFile("/tmp/muse-code-prompt.txt", ctx.instruction);
  try {
    await execChecked(
      ctx.env,
      `${pathExport}; mkdir -p /logs/agent; ${parts.join(" ")} 2> >(tee /logs/agent/muse-code.stderr.log >&2) </dev/null | tee /logs/agent/muse-code.jsonl`,
      {
        env: runEnv,
        timeoutMs: ctx.timeoutMs,
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
        label: "muse-code",
      },
    );
  } finally {
    await ctx.env
      .exec(
        'mkdir -p /logs/agent/sessions && cp -R "${XDG_DATA_HOME:-$HOME/.local/share}"/muse/sessions/. /logs/agent/sessions/ 2>/dev/null || true',
        { ...(ctx.agentUser ? { user: ctx.agentUser } : {}) },
      )
      .catch(() => undefined);
  }
}
