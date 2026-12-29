import { readFileSync } from "node:fs";
import { MAX_TOTAL_MEMORY_MB } from "../../contracts/resources.js";
import { gateways } from "../../gateway/registry.js";
import { requestJson } from "./api-client.js";
import { flag, type Values } from "./args.js";
import { Flow } from "./inline.js";
import { ask, Cancelled, choose, interactive, step } from "./tui.js";

/** A key a workspace can paste. Subscriptions connect in the app, under My Subscriptions. */
interface Provider {
  label: string;
  kind: string;
  description: string;
  sandbox?: true;
  /** Fields asked for besides the secret, as the API names them. */
  extra?: { field: "tokenId" | "teamId" | "projectId" | "endpoint"; prompt: string }[];
  secretPrompt?: string;
}

const PROVIDERS: Provider[] = [
  { label: "OpenAI API Key", kind: "openai", description: "GPT models through any harness" },
  {
    label: "Anthropic API Key",
    kind: "anthropic",
    description: "Claude models through any harness",
  },
  { label: "Meta API Key", kind: "meta", description: "Meta models through any harness" },
  {
    label: "Amazon Bedrock",
    kind: "amazon-bedrock",
    description: "Models on your AWS account through any harness",
    // A region and one way to sign in: apiKey; accessKeyId and secretAccessKey; or roleArn.
    secretPrompt: 'Bedrock JSON, such as {"region":"us-east-1","apiKey":"ABSK…"}',
  },
  ...Object.entries(gateways).map(([kind, gateway]) => ({
    label: `${gateway.label} Key`,
    kind,
    description: "Every vendor's models with one key",
  })),
  { label: "Dari Key", kind: "dari", description: "Your Dari router" },
  {
    label: "Custom Endpoint",
    kind: "custom",
    description: "An OpenAI-compatible router or gateway",
    extra: [{ field: "endpoint", prompt: "Base URL (https://…/v1)" }],
  },
  { label: "E2B", kind: "e2b", description: "Runs tasks in its cloud sandboxes", sandbox: true },
  {
    label: "Modal",
    kind: "modal",
    description: "Runs tasks in its cloud sandboxes",
    sandbox: true,
    extra: [{ field: "tokenId", prompt: "Modal token ID (ak-…)" }],
    secretPrompt: "Modal token secret (as-…)",
  },
  {
    label: "Daytona",
    kind: "daytona",
    description: "Runs tasks in its cloud sandboxes",
    sandbox: true,
  },
  {
    label: "Vercel Sandbox",
    kind: "vercel",
    description: "Runs tasks in its cloud sandboxes",
    sandbox: true,
    extra: [
      { field: "teamId", prompt: "Vercel team ID" },
      { field: "projectId", prompt: "Vercel project ID" },
    ],
  },
];

/** Command-line memory is GiB, while the API counts whole MiB. */
export function credentialLimits(values: Values, clear = false) {
  const limits: Record<string, number | null> = {};
  for (const [option, field, scale, max] of [
    ["max-sandboxes", "maxSandboxes", 1, 1000],
    ["max-builds", "maxBuilds", 1, 1000],
    ["max-total-memory-gb", "maxTotalMemoryMb", 1024, MAX_TOTAL_MEMORY_MB],
  ] as const) {
    const text = flag(values, option);
    if (text === undefined) continue;
    if (clear && text === "none") {
      limits[field] = null;
      continue;
    }
    const value = Number(text) * scale;
    if (!Number.isInteger(value) || value < 1 || value > max)
      throw new Error(`Invalid --${option} value: ${text}`);
    limits[field] = value;
  }
  return limits;
}

/**
 * `credential add`: interactively, a page per choice; otherwise from flags. Secrets come from a
 * masked prompt, `--value-env NAME`, `--value-file PATH`, or `--value-stdin`, never from an argument.
 */
export async function addCredential(
  base: string,
  values: Values,
): Promise<Record<string, unknown>> {
  const flow = new Flow("Connect a Credential");
  try {
    return await connect(base, values, flow);
  } finally {
    flow.close();
  }
}
async function connect(base: string, values: Values, flow: Flow) {
  const provider = await pickProvider(values, flow);
  const name =
    flag(values, "name") ??
    (interactive() && !flag(values, "kind")
      ? await ask(flow, "Name This Credential", {
          placeholder: `${provider.label} (enter to keep)`,
          fallback: provider.label,
        })
      : undefined) ??
    provider.label;
  const extra: Record<string, string> = {};
  for (const { field, prompt } of provider.extra ?? []) {
    const given = flag(
      values,
      field.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`),
    );
    const value =
      given ?? (interactive() ? await ask(flow, prompt, { placeholder: prompt }) : undefined);
    if (!value)
      throw new Error(
        `${provider.label} needs --${field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
      );
    extra[field] = value;
  }
  const limits = credentialLimits(values);
  const body = (value: string) => ({
    name,
    kind: provider.kind,
    auth: "api-key",
    value,
    ...extra,
    ...limits,
  });
  const supplied = await suppliedSecret(values);
  if (supplied) return await requestJson(base, "POST", body(supplied));
  if (!interactive())
    throw new Error("pass the secret with --value-env NAME, --value-file PATH or --value-stdin");
  let saved: Record<string, unknown> | undefined;
  const entered = await ask(flow, provider.secretPrompt ?? `${provider.label}`, {
    secret: true,
    details: ["Stored encrypted in your workspace; only its admins can change it."],
    submit: async (value) => {
      saved = await requestJson(base, "POST", body(value));
    },
  });
  if (!entered || !saved) throw new Cancelled();
  return saved;
}

async function pickProvider(values: Values, flow: Flow): Promise<Provider> {
  const kind = flag(values, "kind");
  if (kind) {
    const found = PROVIDERS.find((provider) => provider.kind === kind);
    if (!found)
      throw new Error(
        `unknown --kind ${kind}; one of ${[...new Set(PROVIDERS.map((p) => p.kind))].join(", ")}`,
      );
    return found;
  }
  if (!interactive()) throw new Error("credential add needs --kind when not in a terminal");
  const sandbox =
    (await choose(flow, "What do you want to connect?", [
      { label: "Model Access", description: "An API key that runs models" },
      {
        label: "Sandbox",
        description: "A cloud account that runs tasks: E2B, Modal, Daytona, Vercel",
      },
    ])) === 1;
  const offered = PROVIDERS.filter((provider) => (provider.sandbox === true) === sandbox);
  const index = await choose(
    flow,
    sandbox ? "Which sandbox?" : "Which model access?",
    offered.map((provider) => ({ label: provider.label, description: provider.description })),
  );
  return offered[index] as Provider;
}

async function suppliedSecret(values: Values): Promise<string | undefined> {
  const variable = flag(values, "value-env");
  const file = flag(values, "value-file");
  const stdin = values["value-stdin"] === true;
  if (Number(file !== undefined) + Number(variable !== undefined) + Number(stdin) > 1)
    throw new Error("Choose only one of --value-env, --value-file and --value-stdin");
  if (variable !== undefined) {
    const value = process.env[variable]?.trim();
    if (!value) throw new Error(`${variable} is empty`);
    return value;
  }
  if (file !== undefined || stdin) {
    const value = readFileSync(file ?? 0, "utf8").trim();
    if (!value) throw new Error("The credential input is empty");
    return value;
  }
  return undefined;
}

export const savedLine = (credential: Record<string, unknown>) =>
  step(`Connected ${String(credential.name ?? "credential")} (${String(credential.id ?? "")})`);
