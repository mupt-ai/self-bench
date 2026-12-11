import { z } from "zod";
import { parseAgentContractText } from "./agent-contract.js";
import {
  changesSomething,
  credentialId,
  harnessChanges,
  harnessFits,
  subagentSchema,
} from "./conditions.js";
import { harnessIdSchema } from "./harnesses.js";

/**
 * Normalizes legacy `harness` field to `agent`, parses YAML `contractYaml` into `contract`,
 * and defaults `agent` to `contract.name` when a declarative BYO-agent contract is provided.
 */
function normalizeSavedHarness(given: unknown): unknown {
  if (!given || typeof given !== "object" || Array.isArray(given)) return given;
  const { harness, contractYaml, ...rest } = given as Record<string, unknown>;
  const next: Record<string, unknown> = { ...rest };
  if (harness !== undefined && !("agent" in next)) next.agent = harness;
  if (typeof contractYaml === "string" && !("contract" in next)) {
    next.contract = parseAgentContractText(contractYaml);
  }
  if (
    next.agent === undefined &&
    next.contract &&
    typeof next.contract === "object" &&
    !Array.isArray(next.contract) &&
    typeof (next.contract as { name?: unknown }).name === "string"
  ) {
    next.agent = (next.contract as { name: string }).name;
  }
  return next;
}

const { harness: _, ...changes } = harnessChanges;

/**
 * A saved harness (`/api/orgs/{org}/harnesses`): either a workspace's named change to a built-in
 * agent (skills, instructions, options, subagent model) OR a declarative BYO-agent contract
 * (`contract` / `contractYaml`). Any of the workspace's runs picks it by id.
 */
export const savedHarnessSchema = z.preprocess(
  normalizeSavedHarness,
  z
    .object({
      ...changes,
      /** The agent it runs or customizes: a built-in harness or the BYO contract's name. */
      agent: harnessIdSchema.optional(),
      /** Its subagent model, and the credential that serves it: the first that can when unset. */
      subagent: subagentSchema
        .extend({ credentialId: credentialId.optional() })
        .strict()
        .optional(),
    })
    .strict()
    .refine(changesSomething, {
      message: "a harness adds a contract, skill, instructions, options, or a subagent model",
    })
    .superRefine((saved, context) => harnessFits({ ...saved, harness: saved.agent }, context)),
);
export type SavedHarnessDraft = z.infer<typeof savedHarnessSchema>;
