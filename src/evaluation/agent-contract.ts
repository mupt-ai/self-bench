import { createHash } from "node:crypto";
import {
  type AgentContract,
  type AgentContractInput,
  agentContractInputSchema,
  canonicalAgentContractJson,
  parseAgentContractText,
} from "../contracts/agent-contract.js";

/** Computes the canonical SHA-256 digest (`sha256:<hex>`) for a declarative BYO-agent contract. */
export function agentContractDigest(contract: Omit<AgentContractInput, "digest">): string {
  const hash = createHash("sha256").update(canonicalAgentContractJson(contract)).digest("hex");
  return `sha256:${hash}`;
}

/**
 * Validates and pins a BYO-agent contract to its canonical SHA-256 digest. If the input already
 * supplies a `digest`, verifies it matches the computed digest and throws on mismatch.
 */
export function pinAgentContract(input: AgentContractInput): AgentContract {
  const parsed = agentContractInputSchema.parse(input);
  const { digest: supplied, ...body } = parsed;
  const computed = agentContractDigest(body);
  if (supplied && supplied !== computed) {
    throw new Error(
      `Agent contract digest mismatch for ${parsed.name}: expected ${supplied}, computed ${computed}`,
    );
  }
  return { ...body, digest: computed };
}

/** Parses YAML or JSON contract text, validates its schema, and returns the digest-pinned contract. */
export function parseAndPinAgentContract(text: string): AgentContract {
  return pinAgentContract(agentContractInputSchema.parse(parseAgentContractText(text)));
}
