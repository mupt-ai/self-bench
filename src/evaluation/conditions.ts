import { createHash } from "node:crypto";
import type { z } from "zod";
import {
  conditionHarness,
  conditionRunsOn,
  type conditionSchema,
  type SubagentThinking,
} from "../contracts/conditions.js";
import type { RunCondition } from "../contracts/evaluation.js";
import { canonicalOptions, harnessOptionArguments } from "../contracts/harness-options.js";
import { harnessLabel, isSubagentConfigurable, supportsSkills } from "../contracts/harnesses.js";
import type { Harness } from "../gateway/routing.js";
import { pinAgentContract } from "./agent-contract.js";

export type { RunCondition };

/** A condition as a batch names it; `environment` is its environment's name, once found. */
export function runCondition(
  given: Omit<z.infer<typeof conditionSchema>, "subagent"> & {
    subagent?:
      | { catalogId: string; prompt: string; thinking?: SubagentThinking | undefined }
      | undefined;
  },
  environmentName?: string,
): RunCondition {
  // A set of skills, in one order, so the same set is the same condition however it was listed.
  const skills = [...new Set(given.skills)].sort();
  const instructions = given.instructions || undefined;
  const contract = given.contract ? pinAgentContract(given.contract) : undefined;
  const harnessOptions = Object.keys(given.harnessOptions ?? {}).length
    ? canonicalOptions(given.harnessOptions ?? {})
    : undefined;
  // Its level is added only when picked, so a condition without one keeps the id it always had.
  const subagent = given.subagent
    ? {
        catalogId: given.subagent.catalogId,
        prompt: given.subagent.prompt,
        ...(given.subagent.thinking ? { thinking: given.subagent.thinking } : {}),
      }
    : undefined;
  // Named only when no options carry it, so a condition's id is the same whichever way it names it.
  const harness = conditionHarness({ ...given, ...(contract ? { contract } : {}) });
  const named = harness && !harnessOptions ? harness : undefined;
  const id = createHash("sha256")
    .update(
      JSON.stringify({
        skills,
        instructions: instructions ?? "",
        // Added only when set, so a condition without one keeps the id it always had.
        ...(given.environment !== undefined ? { environment: given.environment } : {}),
        ...(harnessOptions ? { harnessOptions } : {}),
        ...(named ? { harness: named } : {}),
        ...(contract ? { contractDigest: contract.digest } : {}),
        ...(subagent ? { subagent } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 12);
  return {
    id,
    name: given.name,
    skills,
    ...(instructions ? { instructions } : {}),
    ...(harness ? { harness } : {}),
    ...(contract ? { contract } : {}),
    ...(harnessOptions ? { harnessOptions } : {}),
    ...(given.environment !== undefined
      ? { environment: { id: given.environment, name: environmentName ?? given.name } }
      : {}),
    ...(subagent ? { subagent } : {}),
  };
}

/** Why `condition` cannot run on `harness`, if it cannot. */
export function conditionRefusal(condition: RunCondition, harness: Harness): string | undefined {
  if (condition.skills.length && !supportsSkills(harness))
    return `${condition.name} adds skills, which only Claude Code, Codex, and Pi load`;
  return undefined;
}

/** Why none of `harnesses` runs a condition that narrows the harnesses it runs on, if none does. */
export function conditionUnmatched(
  condition: RunCondition,
  harnesses: readonly Harness[],
): string | undefined {
  if (harnesses.some((harness) => conditionRunsOn(condition, harness))) return undefined;
  const only = conditionHarness(condition);
  // A subagent model is what rules the harnesses out when none of them takes one.
  if (condition.subagent && harnesses.every((harness) => !isSubagentConfigurable(harness)))
    return `${condition.name} sets a subagent model, which only Claude Code and Codex take, and no picked model runs either`;
  const named = only ? harnessLabel(only, condition.contract) : "a harness";
  return `${condition.name} is for ${named}, which no picked model runs`;
}

/** The `harbor run` arguments that apply a condition to a trial on `harness`. */
export function conditionArguments(
  condition: RunCondition | undefined,
  harness: Harness,
): string[] {
  if (!condition) return [];
  return [
    ...condition.skills.flatMap((skill) => ["--skill", skill]),
    ...(condition.instructions ? ["--extra-instruction", condition.instructions] : []),
    ...harnessOptionArguments(condition.harnessOptions, harness),
  ];
}
