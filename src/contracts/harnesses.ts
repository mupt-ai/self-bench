import { z } from "zod";
import { type AgentContract, type AgentProtocol, HARNESS_NAME_PATTERN } from "./agent-contract.js";
import type { ThinkingLevel } from "./models.js";

export const harnessIds = [
  "codex",
  "claude-code",
  "pi",
  "mini-swe-agent",
  "terminus-2",
  "muse-code",
] as const;

/** One of the 6 built-in Harbor harnesses shipped with SelfBench. */
export type BuiltinHarness = (typeof harnessIds)[number];

/** Open harness identifier: any built-in harness or a declarative BYO-agent contract slug. */
export type Harness = BuiltinHarness | (string & {});

/** Validates a built-in harness ID or a BYO-agent contract slug. */
export const harnessIdSchema = z
  .string()
  .trim()
  .regex(HARNESS_NAME_PATTERN, "invalid harness identifier");

export function isBuiltinHarness(harness: string): harness is BuiltinHarness {
  return (harnessIds as readonly string[]).includes(harness);
}

/** Every level but the provider default, as most Harbor adapters spell them ("none" for off). */
const STANDARD_REASONING: Partial<Record<ThinkingLevel, string>> = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** Declarative specification of one built-in harness on the same protocol seam as BYO agents. */
export interface BuiltinHarnessSpec {
  readonly id: BuiltinHarness;
  readonly label: string;
  readonly protocol: AgentProtocol | "meta";
  readonly skills: boolean;
  readonly subagent: { readonly configurable: boolean; readonly description: string };
  /** The Harbor agent kwarg name carrying a thinking level. */
  readonly thinkingArgument: string;
  /** The thinking levels this adapter accepts, as it spells them. */
  readonly thinking: Partial<Record<ThinkingLevel, string>>;
  /** Whether the gateway pins thinking (false only for Claude Code, which sends per-call effort). */
  readonly pinThinkingInGateway: boolean;
  /** Exclusive native provider for a vendor CLI that no gateway serves directly. */
  readonly exclusiveProvider?: "meta";
  /** Harbor agent target on the gateway route. */
  readonly gatewayAgent: string;
}

/** Single declarative registry for all built-in harnesses. */
export const builtinHarnesses: Record<BuiltinHarness, BuiltinHarnessSpec> = {
  codex: {
    id: "codex",
    label: "Codex",
    protocol: "openai-responses",
    skills: true,
    subagent: { configurable: true, description: "Configurable default for delegated agents." },
    thinkingArgument: "reasoning_effort",
    thinking: STANDARD_REASONING,
    pinThinkingInGateway: true,
    gatewayAgent: "harbor_gateway:GatewayCodex",
  },
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    protocol: "anthropic-messages",
    skills: true,
    subagent: { configurable: true, description: "Configurable delegation model override." },
    thinkingArgument: "reasoning_effort",
    thinking: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    pinThinkingInGateway: false,
    gatewayAgent: "harbor_gateway:SelfBenchClaudeCode",
  },
  pi: {
    id: "pi",
    label: "Pi",
    protocol: "openai-completions",
    skills: true,
    subagent: { configurable: false, description: "This adapter has no delegation extension." },
    thinkingArgument: "thinking",
    thinking: {
      off: "off",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    pinThinkingInGateway: true,
    gatewayAgent: "harbor_gateway:GatewayPi",
  },
  "mini-swe-agent": {
    id: "mini-swe-agent",
    label: "Mini-SWE-Agent",
    protocol: "openai-completions",
    skills: false,
    subagent: { configurable: false, description: "This adapter has no delegation model setting." },
    thinkingArgument: "reasoning_effort",
    thinking: STANDARD_REASONING,
    pinThinkingInGateway: true,
    gatewayAgent: "mini-swe-agent",
  },
  "terminus-2": {
    id: "terminus-2",
    label: "Terminus 2",
    protocol: "openai-completions",
    skills: false,
    subagent: {
      configurable: false,
      description: "Summarization calls are not configurable delegated agents.",
    },
    thinkingArgument: "reasoning_effort",
    thinking: STANDARD_REASONING,
    pinThinkingInGateway: true,
    gatewayAgent: "terminus-2",
  },
  "muse-code": {
    id: "muse-code",
    label: "Muse Code",
    protocol: "meta",
    skills: false,
    subagent: {
      configurable: false,
      description: "This adapter has no verified delegation model override.",
    },
    thinkingArgument: "reasoning_effort",
    thinking: STANDARD_REASONING,
    pinThinkingInGateway: true,
    exclusiveProvider: "meta",
    gatewayAgent: "harbor_muse:SelfBenchMuseCode",
  },
};

export const harnessLabels: Record<BuiltinHarness, string> = Object.fromEntries(
  harnessIds.map((id) => [id, builtinHarnesses[id].label]),
) as Record<BuiltinHarness, string>;

export const subagentSupport: Record<
  BuiltinHarness,
  { configurable: boolean; description: string }
> = Object.fromEntries(harnessIds.map((id) => [id, builtinHarnesses[id].subagent])) as Record<
  BuiltinHarness,
  { configurable: boolean; description: string }
>;

/** Human-readable label for any built-in or BYO harness. */
export function harnessLabel(
  harness: Harness,
  contract?: Pick<AgentContract, "name" | "label">,
): string {
  if (isBuiltinHarness(harness)) return builtinHarnesses[harness].label;
  return contract?.label ?? contract?.name ?? harness;
}

export function supportsSkills(harness: Harness): boolean {
  return isBuiltinHarness(harness) && builtinHarnesses[harness].skills;
}

export function isSubagentConfigurable(harness: Harness): boolean {
  return isBuiltinHarness(harness) && builtinHarnesses[harness].subagent.configurable;
}

export function harnessProtocol(
  harness: Harness,
  contract?: Pick<AgentContract, "protocol">,
): AgentProtocol | "meta" {
  if (contract) return contract.protocol;
  return isBuiltinHarness(harness) ? builtinHarnesses[harness].protocol : "openai-completions";
}
