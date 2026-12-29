import { endpointModel } from "@mupt-ai/dari-gateway";
import { explicitModelSlug } from "@mupt-ai/dari-gateway/model-names";
import type { AgentContract, AgentProtocol } from "../../contracts/agent-contract.js";
import { builtinHarnesses, harnessProtocol, isBuiltinHarness } from "../../contracts/harnesses.js";
import type { ThinkingLevel } from "../../contracts/models.js";
import type { GatewayConnection } from "../../gateway/connection.js";
import { catalogEntry } from "../../gateway/live-catalog.js";
import { gateways } from "../../gateway/registry.js";
import { thinkingArguments } from "../../gateway/routing.js";
import type { CustomEndpointApi, PinnedThinking, TrialKey } from "../../gateway/trial-key.js";
import { isDariRun } from "../cost/dari/cost.js";
import type { EvaluationInput, EvaluationRun, Harness } from "../types.js";
import { refuseTrial } from "./refusal.js";

/**
 * How a trial's agent reaches its model. Every API key — and every declarative BYO contract —
 * goes through SelfBench's gateway, which pins the model, holds the key, and records cost.
 * Direct exceptions: Dari's router on Pi, and Muse Code on a Meta key.
 */
export type TrialRoute = "gateway" | "direct";

export function trialRoute(
  input: Pick<EvaluationInput, "credentials" | "modelName">,
  harness: Harness,
): TrialRoute {
  if (harness === "pi" && isDariRun(input)) return "direct";
  return harness === "muse-code" && input.credentials?.provider === "meta" ? "direct" : "gateway";
}

/**
 * The gateway's id for the trial's model, `provider/model`: a custom endpoint's under `custom/`,
 * and on a private subscription the plan's own id (recorded as `dari-link/<provider>/<model>`).
 */
export function gatewayModelId(input: Pick<EvaluationInput, "credentials" | "modelName">): string {
  const rest = input.modelName.slice(input.modelName.indexOf("/") + 1);
  if (input.credentials?.provider === "custom") return `custom/${rest}`;
  return input.credentials?.provider === "dari-link" ? rest : input.modelName;
}

/**
 * The API a custom endpoint is called with for the harness or BYO contract, derived from its
 * declared wire protocol (`openai-responses`, `anthropic-messages`, or default Chat Completions).
 */
export function customEndpointApi(
  input: Pick<EvaluationInput, "credentials">,
  harness: Harness,
  contract?: Pick<AgentContract, "protocol">,
): { api?: CustomEndpointApi } {
  if (input.credentials?.provider !== "custom") return {};
  const protocol = harnessProtocol(harness, contract);
  if (protocol === "openai-responses") return { api: "openai-responses" };
  return protocol === "anthropic-messages" ? { api: "anthropic-messages" } : {};
}

/**
 * Whether the trial's endpoint picks each call's reasoning effort, so the gateway sends none
 * (TrialKey.endpointEffort).
 */
export function endpointPicksEffort(
  input: Pick<EvaluationInput, "credentials" | "modelName">,
  harness: Harness,
  endpoint?: string | null,
): boolean {
  const provider = input.credentials?.provider;
  if (provider === "dari") return true;
  if (provider !== "custom") return false;
  return harness === "codex" || (!!endpoint && !!endpointModel(endpoint, gatewayModelId(input)));
}

/** A model as the gateway's requests name it: `dari/model/<id>`, or Dari's router as it is. */
const requestName = (id: string) => (id.startsWith("dari/") ? id : explicitModelSlug(id));

/** The model name a gateway trial's requests carry, which the gateway serves exactly. */
export function gatewayRequestModel(input: Pick<EvaluationInput, "credentials" | "modelName">) {
  return requestName(gatewayModelId(input));
}

/**
 * The thinking level the gateway pins a trial to. Pinned for every harness except Claude Code
 * (whose side calls disable thinking); always pinned for BYO contracts.
 */
export function pinnedThinking(
  harness: Harness,
  level?: ThinkingLevel,
): PinnedThinking | undefined {
  if (!level || level === "default") return undefined;
  const pin = isBuiltinHarness(harness) ? builtinHarnesses[harness].pinThinkingInGateway : true;
  return pin ? level : undefined;
}

/** A run's subagent model as its trial key names it. */
export function subagentKey(
  subagent: NonNullable<EvaluationInput["subagent"]>,
): NonNullable<TrialKey["subagent"]> {
  const { model, credentialId, thinking } = subagent;
  return {
    model,
    credentialId,
    ...(thinking && thinking !== "default" ? { thinking } : {}),
  };
}

/** Whether the trial's agent may use web tools. */
export function webToolsAllowed(
  condition: EvaluationRun["condition"],
  harness: Harness,
  publicNetwork: boolean,
): boolean {
  if (publicNetwork) return true;
  return (
    isBuiltinHarness(harness) && condition?.harnessOptions?.[harness]?.disable_web_search === false
  );
}

/** Variables any model key or endpoint could travel under; a gateway trial's agent gets none. */
const MODEL_VARIABLES = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "META_API_KEY",
  "MUSE_CODE_BASE_URL",
  ...Object.values(gateways).map((gateway) => gateway.keyVariable),
];

/** What Harbor runs a trial's solver as: its agent, model name, arguments, environment and hosts. */
export interface SolverTrial {
  model: string;
  agent: string;
  agentArguments: string[];
  child: NodeJS.ProcessEnv;
  extraAllowedHosts: string[];
}

/** Wires gateway credentials & base URL into `child` according to the harness wire protocol. */
function wireProtocolEnv(
  child: NodeJS.ProcessEnv,
  protocol: AgentProtocol,
  connection: GatewayConnection,
): void {
  if (protocol === "anthropic-messages") {
    Object.assign(child, {
      ANTHROPIC_API_KEY: connection.key,
      ANTHROPIC_BASE_URL: connection.anthropicBase,
    });
    return;
  }
  Object.assign(child, {
    OPENAI_API_KEY: connection.key,
    OPENAI_BASE_URL: connection.openAiBase,
    OPENAI_API_BASE: connection.openAiBase,
  });
}

/**
 * Adapts a trial's connection to its harness (built-in or declarative BYO contract).
 * When `contract` is provided, `contractPath` points to the staged frozen JSON file read by
 * `harbor_agents:ContractAgent`.
 */
export function gatewayTrial(
  input: EvaluationInput,
  harness: Harness,
  model: string,
  env: NodeJS.ProcessEnv,
  connection?: GatewayConnection,
  contract?: { readonly spec: AgentContract; readonly path: string },
): SolverTrial {
  if (trialRoute(input, harness) === "gateway") {
    if (!connection) throw refuseTrial("Model gateway connection is missing");
    return gatewayRouted(input, harness, env, connection, contract);
  }
  const muse = harness === "muse-code";
  const host = (url: string | undefined) => (url ? [new URL(url).hostname] : []);
  return {
    model: input.credentials?.provider === "dari" ? "openai/dari/routing" : model,
    agent: muse ? "harbor_muse:SelfBenchMuseCode" : "harbor_agents:DariPi",
    agentArguments: [
      ...thinkingArguments(harness, input.thinking),
      ...(muse ? [] : ["--agent-kwarg", "model_api=openai-completions"]),
    ],
    child: { ...env },
    extraAllowedHosts: muse ? ["api.meta.ai"] : host(env.OPENAI_BASE_URL),
  };
}

/** The hosts a trial's sandbox may reach: its model's, any contract hosts, and the judge's. */
export function allowedHosts(
  solver: Pick<SolverTrial, "extraAllowedHosts">,
  judge?: Pick<GatewayConnection, "host">,
): string[] {
  return [...new Set([...solver.extraAllowedHosts, ...(judge ? [judge.host] : [])])];
}

function subagentArguments({ subagent }: Pick<EvaluationInput, "subagent">): string[] {
  if (!subagent) return [];
  return [
    "--agent-kwarg",
    `subagent_model=${requestName(subagent.model)}`,
    ...(subagent.prompt === undefined
      ? []
      : ["--agent-kwarg", `subagent_prompt=${JSON.stringify(subagent.prompt)}`]),
  ];
}

function gatewayRouted(
  input: EvaluationInput,
  harness: Harness,
  env: NodeJS.ProcessEnv,
  connection: GatewayConnection,
  contract?: { readonly spec: AgentContract; readonly path: string },
): SolverTrial {
  const child = { ...env };
  for (const name of MODEL_VARIABLES) delete child[name];
  const requestModel = gatewayRequestModel(input);
  const extraAllowedHosts = [connection.host];

  if (contract) {
    wireProtocolEnv(child, contract.spec.protocol, connection);
    if (input.thinking && input.thinking !== "default") {
      child.SELFBENCH_THINKING = input.thinking;
    }
    return {
      model: requestModel,
      agent: "harbor_agents:ContractAgent",
      agentArguments: ["--agent-kwarg", `contract_path=${JSON.stringify(contract.path)}`],
      child,
      extraAllowedHosts: [
        ...new Set([...extraAllowedHosts, ...(contract.spec.allowed_hosts ?? [])]),
      ],
    };
  }

  const agent = isBuiltinHarness(harness) ? builtinHarnesses[harness].gatewayAgent : harness;
  if (harness === "muse-code") {
    const base = connection.openAiBase;
    return {
      model: `meta/${requestModel}`,
      agent,
      agentArguments: [
        ...thinkingArguments("muse-code", input.thinking),
        "--agent-kwarg",
        `base_url=${base}`,
        "--agent-kwarg",
        `bearer_base_url=${base}`,
      ],
      child: { ...child, META_API_KEY: connection.key },
      extraAllowedHosts,
    };
  }
  const protocol = harnessProtocol(harness);
  if (protocol !== "meta") wireProtocolEnv(child, protocol, connection);
  const model = harness === "claude-code" ? requestModel : `openai/${requestModel}`;
  const agentArguments =
    harness === "claude-code"
      ? [...thinkingArguments(harness, input.thinking), ...subagentArguments(input)]
      : harness === "pi"
        ? [
            "--agent-kwarg",
            "model_api=openai-completions",
            "--agent-kwarg",
            `model_details=${JSON.stringify(piModelDetails(input))}`,
          ]
        : harness === "codex"
          ? [
              ...thinkingArguments(harness, input.thinking),
              ...(acceptsImages(input) ? [] : ["--agent-kwarg", "view_image=false"]),
              ...subagentArguments(input),
            ]
          : [];
  return { model, agent, agentArguments, child, extraAllowedHosts };
}

/** Whether the trial's model (and subagent model) reads images, as the model catalog lists it. */
export function acceptsImages(
  input: Pick<EvaluationInput, "credentials" | "modelName" | "subagent">,
) {
  const ids = [gatewayModelId(input), ...(input.subagent ? [input.subagent.model] : [])];
  return ids.every((id) => catalogEntry(id)?.input_modalities.includes("image") === true);
}

/** Model metadata for Pi's custom endpoint entry in models.json. */
export function piModelDetails(input: Pick<EvaluationInput, "credentials" | "modelName">): object {
  const known = catalogEntry(gatewayModelId(input));
  if (!known) return {};
  return {
    name: known.name,
    input: acceptsImages(input) ? ["text", "image"] : ["text"],
    ...(known.context_window ? { contextWindow: known.context_window } : {}),
    ...(known.max_output_tokens ? { maxTokens: known.max_output_tokens } : {}),
  };
}

/** The tag the gateway records a trial's calls under, unique within its organization. */
export function gatewayTrialTag(run: Pick<EvaluationRun, "id">, index: number): string {
  return `${run.id}/${index}`;
}
