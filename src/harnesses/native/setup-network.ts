import type { NetworkPolicy } from "../../sandbox/task-env/types.js";
import { isReviewTask, resolveAgentNetwork } from "./task-config.js";

/** The agents that `installAgent` installs inside the sandbox. */
const INSTALLS_IN_SANDBOX: ReadonlySet<string> = new Set([
  "pi",
  "harbor_gateway:GatewayPi",
  "harbor_agents:DariPi",
  "codex",
  "harbor_gateway:GatewayCodex",
  "claude-code",
  "harbor_gateway:SelfBenchClaudeCode",
  "muse-code",
  "harbor_muse:SelfBenchMuseCode",
  "mini-swe-agent",
  "harbor_agents:ContractAgent",
]);

/**
 * The network a sandbox starts with. As in Harbor, an agent that installs inside the sandbox
 * does so on the task's own `[environment]` network, before `[agent]` limits it. Every other
 * agent, and a task whose environment is not public, starts on the agent's network.
 */
export function resolveSetupNetwork(
  config: Record<string, unknown>,
  agent: string,
  agentNetwork: NetworkPolicy,
): NetworkPolicy {
  if (agentNetwork.mode === "public" || isReviewTask(config) || !INSTALLS_IN_SANDBOX.has(agent))
    return agentNetwork;
  const environment = resolveAgentNetwork({ environment: config.environment });
  return environment.mode === "public" ? environment : agentNetwork;
}
