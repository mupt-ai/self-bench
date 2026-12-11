import { readFile } from "node:fs/promises";
import type { AgentContract } from "../../contracts/agent-contract.js";
import { parseAndPinAgentContract } from "../../evaluation/agent-contract.js";
import { requestJson } from "./api-client.js";
import { flag, jsonOption, list, org, parse, positional, textOption, type Values } from "./args.js";
import { harnessOptionsFromFlags } from "./harness-flags.js";
import { print, table } from "./output.js";

const FLAGS = {
  name: { type: "string" },
  agent: { type: "string" },
  contract: { type: "string" },
  skill: { type: "string", multiple: true },
  instructions: { type: "string" },
  "instructions-file": { type: "string" },
  option: { type: "string", multiple: true },
  "subagent-model": { type: "string" },
  "subagent-prompt": { type: "string" },
  "subagent-prompt-file": { type: "string" },
  "subagent-credential": { type: "string" },
  "subagent-thinking": { type: "string" },
  body: { type: "string" },
  // What these were before saved conditions were harnesses, still taken.
  harness: { type: "string" },
  "harness-option": { type: "string", multiple: true },
  condition: { type: "string" },
} as const;

interface Saved {
  id: number;
  name: string;
  agent?: string;
  contract?: AgentContract;
  skills: string[];
  instructions?: string;
  harnessOptions?: Record<string, Record<string, unknown>>;
  subagent?: { catalogId: string; prompt: string; thinking?: string; credentialId?: string };
}

/** What a saved harness changes, in a few words. */
function changes(harness: Saved): string {
  const options = Object.values(harness.harnessOptions ?? {}).flatMap(Object.keys).length;
  return [
    harness.contract
      ? `contract ${harness.contract.name} (${harness.contract.protocol}, ${harness.contract.digest.slice(0, 19)})`
      : (harness.agent ?? ""),
    harness.skills.length ? `${harness.skills.length} skills` : "",
    harness.instructions ? "instructions" : "",
    options ? `${options} options` : "",
    harness.subagent
      ? `subagents on ${harness.subagent.catalogId}${harness.subagent.thinking ? ` at ${harness.subagent.thinking}` : ""}`
      : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * `harness list|create|show|update|delete|validate [ID|FILE]`: the workspace's saved harnesses
 * (routes/saved-harnesses.ts), which `run create --saved-harness ID` runs.
 */
export async function savedHarnessCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest, FLAGS);
  if (action === "validate") {
    const source = positional(positionals, 0, "CONTRACT_FILE");
    const text = await readFile(source.startsWith("@") ? source.slice(1) : source, "utf8");
    const pinned = parseAndPinAgentContract(text);
    return print(values, pinned, () => `${pinned.name} (${pinned.protocol}) ${pinned.digest}`);
  }
  const base = `/api/orgs/${encodeURIComponent(org(values))}/harnesses`;
  const one = () => `${base}/${encodeURIComponent(positional(positionals, 0, "ID"))}`;
  const shown = (reply: Record<string, unknown>) => {
    const harness = reply.harness as Saved;
    return `${harness.name} (${harness.id}): ${changes(harness)}`;
  };
  switch (action) {
    case "list": {
      const reply = await requestJson(base);
      return print(values, reply, () =>
        table(reply.harnesses as Saved[], [
          ["ID", (harness) => harness.id],
          ["NAME", (harness) => harness.name],
          ["CHANGES", changes],
        ]),
      );
    }
    case "create": {
      const reply = await requestJson(base, "POST", await harnessFromFlags(values));
      return print(values, reply, () => shown(reply));
    }
    case "update": {
      const reply = await requestJson(one(), "PUT", await harnessFromFlags(values));
      return print(values, reply, () => shown(reply));
    }
    case "show": {
      const reply = await requestJson(one());
      return print(values, reply, () => shown(reply));
    }
    case "delete":
      return print(values, await requestJson(one(), "DELETE"));
    default:
      throw new Error("usage: sbench harness list|create|validate | harness show|update|delete ID");
  }
}

/**
 * A saved harness from `--body JSON|@FILE`, or from `--name` with `--contract YAML|JSON|@FILE`,
 * `--agent`, `--skill`, `--instructions[-file]`, `--option AGENT.OPTION=VALUE`, and `--subagent-*`.
 */
async function harnessFromFlags(values: Values): Promise<unknown> {
  const written = (await jsonOption(values, "body")) ?? (await jsonOption(values, "condition"));
  if (written !== undefined) return written;
  const contractArg = flag(values, "contract");
  const contract = contractArg
    ? parseAndPinAgentContract(
        contractArg.startsWith("@") ? await readFile(contractArg.slice(1), "utf8") : contractArg,
      )
    : undefined;
  const name = flag(values, "name") ?? contract?.label ?? contract?.name;
  if (!name) throw new Error("a harness needs --name, --contract @FILE, or --body JSON|@FILE");
  const instructions = await textOption(values, "instructions");
  const harnessOptions = await harnessOptionsFromFlags([
    ...list(values, "option"),
    ...list(values, "harness-option"),
  ]);
  const catalogId = flag(values, "subagent-model");
  const prompt = await textOption(values, "subagent-prompt");
  const credentialId = flag(values, "subagent-credential");
  const thinking = flag(values, "subagent-thinking");
  if ((prompt !== undefined || credentialId || thinking) && !catalogId)
    throw new Error(
      "--subagent-prompt, --subagent-credential, and --subagent-thinking need --subagent-model",
    );
  const agent = flag(values, "agent") ?? flag(values, "harness") ?? contract?.name;
  return {
    name,
    ...(agent ? { agent } : {}),
    ...(contract ? { contract } : {}),
    skills: list(values, "skill"),
    ...(instructions ? { instructions } : {}),
    ...(harnessOptions ? { harnessOptions } : {}),
    ...(catalogId
      ? {
          subagent: {
            catalogId,
            ...(prompt !== undefined ? { prompt } : {}),
            ...(credentialId ? { credentialId } : {}),
            ...(thinking ? { thinking } : {}),
          },
        }
      : {}),
  };
}
