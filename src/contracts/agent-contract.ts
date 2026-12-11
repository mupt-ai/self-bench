import { z } from "zod";

/** Wire protocols a declarative BYO agent can speak to SelfBench's model gateway. */
const agentProtocols = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export type AgentProtocol = (typeof agentProtocols)[number];

/** Slug identifier for any harness (built-in or custom BYO contract). */
export const HARNESS_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const PUBLIC_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Built-in and Harbor internal agent names that a BYO contract cannot shadow. */
const RESERVED_AGENT_NAMES = new Set([
  "codex",
  "claude-code",
  "pi",
  "mini-swe-agent",
  "terminus-2",
  "muse-code",
  "nop",
  "oracle",
  "selfbench-smoke",
  "custom",
]);

/** Environment keys owned by SelfBench's gateway, sandbox providers, or runtime. */
const RESERVED_ENV_PATTERN =
  /^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|META_|MUSE_|OPENROUTER_|VERCEL_|AWS_|VERTEX_|CLOUD_ML_|GOOGLE_|SELFBENCH_|E2B_|MODAL_|DAYTONA_|DOCKER_)/;
const RESERVED_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "MODEL",
  "INSTRUCTION_FILE",
  "PYTHONPATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
]);

const MAX_COMMAND_LENGTH = 16_000;
const MAX_ENV_VARS = 50;
const MAX_ENV_VALUE_LENGTH = 4_096;
const MAX_SECRETS = 20;
const MAX_ALLOWED_HOSTS = 20;

function isReservedContractEnv(name: string): boolean {
  return RESERVED_ENV_EXACT.has(name) || RESERVED_ENV_PATTERN.test(name);
}

function isSafeAllowedHost(host: string): boolean {
  if (host.length > 253 || !PUBLIC_HOST_PATTERN.test(host)) return false;
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return false;
  return (
    host !== "localhost" &&
    !host.endsWith(".localhost") &&
    !host.endsWith(".local") &&
    !host.endsWith(".internal")
  );
}

const safeEnvKeySchema = z
  .string()
  .trim()
  .regex(ENV_NAME_PATTERN, "use an environment variable name like MY_AGENT_MODE")
  .refine((key) => !isReservedContractEnv(key), "reserved by SelfBench model routing or sandbox");

const allowedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isSafeAllowedHost, "use a public DNS hostname like registry.npmjs.org");

const baseContractFields = {
  version: z.literal(1).default(1),
  name: z
    .string()
    .trim()
    .regex(HARNESS_NAME_PATTERN, "use lowercase letters, digits, '.', '_' or '-'")
    .refine((name) => !RESERVED_AGENT_NAMES.has(name), "conflicts with a built-in agent name"),
  label: z.string().trim().min(1).max(80).optional(),
  protocol: z.enum(agentProtocols).default("openai-completions"),
  install_cmd: z.string().trim().min(1).max(MAX_COMMAND_LENGTH).optional(),
  run_cmd: z.string().trim().min(1).max(MAX_COMMAND_LENGTH),
  env: z
    .record(
      safeEnvKeySchema,
      z
        .string()
        .max(MAX_ENV_VALUE_LENGTH)
        .refine((v) => !v.includes("\0"), "env value cannot contain NUL bytes"),
    )
    .refine((env) => Object.keys(env).length <= MAX_ENV_VARS, `at most ${MAX_ENV_VARS} env vars`)
    .optional(),
  secrets: z
    .array(safeEnvKeySchema)
    .max(MAX_SECRETS)
    .transform((list) => [...new Set(list)].sort())
    .optional(),
  allowed_hosts: z
    .array(allowedHostSchema)
    .max(MAX_ALLOWED_HOSTS)
    .transform((list) => [...new Set(list)].sort())
    .optional(),
  thinking_env: safeEnvKeySchema.optional(),
};

/** Declarative BYO-agent contract before server digest pinning (`digest` optional on input). */
export const agentContractInputSchema = z
  .object({
    ...baseContractFields,
    digest: z.string().trim().regex(DIGEST_PATTERN, "digest must be sha256:<64 hex>").optional(),
  })
  .strict();

/** Frozen, digest-pinned BYO-agent contract persisted on saved harnesses and evaluation runs. */
const agentContractSchema = z
  .object({
    ...baseContractFields,
    digest: z.string().trim().regex(DIGEST_PATTERN, "digest must be sha256:<64 hex>"),
  })
  .strict();

export type AgentContractInput = z.infer<typeof agentContractInputSchema>;
export type AgentContract = z.infer<typeof agentContractSchema>;

/**
 * Deterministic canonical JSON payload hashed by both TypeScript and Python (`ContractAgent`)
 * to compute and verify `contract.digest`. Excludes `digest` and display-only `label`.
 */
export function canonicalAgentContractJson(contract: Omit<AgentContractInput, "digest">): string {
  const envEntries = Object.entries(contract.env ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const secrets = [...new Set(contract.secrets ?? [])].sort();
  const allowedHosts = [...new Set(contract.allowed_hosts ?? [])].sort();
  const ordered: Record<string, unknown> = {};
  if (allowedHosts.length) ordered.allowed_hosts = allowedHosts;
  if (envEntries.length) ordered.env = Object.fromEntries(envEntries);
  if (contract.install_cmd) ordered.install_cmd = contract.install_cmd;
  ordered.name = contract.name;
  ordered.protocol = contract.protocol;
  ordered.run_cmd = contract.run_cmd;
  if (secrets.length) ordered.secrets = secrets;
  if (contract.thinking_env) ordered.thinking_env = contract.thinking_env;
  ordered.version = contract.version;
  return JSON.stringify(ordered);
}

/** Parses a YAML (`agent.yaml` / `contract.yaml`) or JSON BYO-agent contract document. */
export function parseAgentContractText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Agent contract is empty");
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  return parseContractYaml(text);
}

function stripTrailingComment(raw: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = undefined;
    } else if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1] ?? ""))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteScalar(raw: string): string | number | boolean {
  const value = stripTrailingComment(raw);
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return JSON.parse(value);
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function parseContractYaml(text: string): Record<string, unknown> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const result: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    if (!line.trim() || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const keyMatch = /^([a-z_][a-z0-9_]*)\s*:(.*)$/.exec(line);
    if (!keyMatch) throw new Error(`Invalid YAML at line ${i + 1}: ${line.trim()}`);
    const [, key = "", rest = ""] = keyMatch;
    const inline = rest.trim();
    i += 1;
    if (inline === "|" || inline === "|-" || inline === ">" || inline === ">-") {
      const folded = inline.startsWith(">");
      const block: string[] = [];
      let baseIndent: number | undefined;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (!current.trim()) {
          block.push("");
          i += 1;
          continue;
        }
        const indent = current.length - current.trimStart().length;
        if (indent === 0) break;
        baseIndent ??= indent;
        block.push(current.slice(Math.min(indent, baseIndent)));
        i += 1;
      }
      while (block.length && block[block.length - 1] === "") block.pop();
      result[key] = folded ? block.join(" ") : block.join("\n");
      continue;
    }
    if (inline.startsWith("[") && inline.endsWith("]")) {
      const inner = inline.slice(1, -1).trim();
      result[key] = inner ? inner.split(",").map((item) => String(unquoteScalar(item))) : [];
      continue;
    }
    if (inline && !inline.startsWith("#")) {
      result[key] = unquoteScalar(inline);
      continue;
    }
    // Indented block: either a string list (`- item`) or a flat string map (`KEY: value`).
    const items: string[] = [];
    const map: Record<string, string> = {};
    let mode: "list" | "map" | undefined;
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (!current.trim() || /^\s*#/.test(current)) {
        i += 1;
        continue;
      }
      if (!/^\s+/.test(current)) break;
      const stripped = current.trim();
      if (stripped.startsWith("- ")) {
        if (mode === "map") throw new Error(`Mixed map and list at line ${i + 1}`);
        mode = "list";
        items.push(String(unquoteScalar(stripped.slice(2))));
      } else {
        if (mode === "list") throw new Error(`Mixed list and map at line ${i + 1}`);
        mode = "map";
        const entry = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(stripped);
        if (!entry) throw new Error(`Invalid map entry at line ${i + 1}: ${stripped}`);
        map[entry[1] ?? ""] = String(unquoteScalar(entry[2] ?? ""));
      }
      i += 1;
    }
    if (mode === "list") result[key] = items;
    else if (mode === "map") result[key] = map;
  }
  return result;
}
