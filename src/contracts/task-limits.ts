import { z } from "zod";
import { AGENT_MINUTES } from "./agent-limit.js";
import type { ResourceLimits } from "./resources.js";

/**
 * What a SelfBench-built task may use, as its task.toml says it: the sandbox's size
 * (`[environment]`), how long its agent and tests may take (`timeout_sec`), and the sites each
 * may reach (`allowed_hosts`).
 */
export interface TaskLimits {
  cpus: number;
  memoryMb: number;
  storageMb: number;
  agentMinutes: number;
  testMinutes: number;
  agentHosts: string[];
  testHosts: string[];
}

/**
 * The limits a person has changed on a task. They are kept on its row, not in its bundle, which
 * can be hundreds of MB, and are written into its task.toml wherever that is read
 * (harnesses/harbor/task-limits.ts).
 */
export type TaskLimitEdits = Partial<TaskLimits> & {
  /**
   * Sites added to the ones its tests reach without an edit. Only the migration from repository
   * settings wrote these; setting `testHosts` replaces them.
   */
  addedTestHosts?: string[];
};

/** The least and most each limit may be set to; a sandbox account may allow less. */
export const LIMIT_BOUNDS = {
  cpus: { min: 1, max: 64 },
  memoryMb: { min: 1024, max: 256 * 1024 },
  storageMb: { min: 1024, max: 500 * 1024 },
  agentMinutes: { min: 1, max: 180 },
  testMinutes: { min: 1, max: 120 },
} as const;

/** The most sites one list may hold. */
export const MAX_TASK_HOSTS = 50;
/** The most tasks one request may read, which can mean reading a bundle each, or change. */
export const MAX_LIMIT_READS = 50;
export const MAX_LIMIT_EDITS = 500;

/** A full DNS name: at least two labels, the last with a letter, so never an address or a bare name. */
const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The host a person named, as `example.com` or a pasted `https://example.com/page`; else undefined. */
export function siteHost(value: string): string | undefined {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "");
  return HOST.test(host) ? host : undefined;
}

/** Splits a typed list (spaces, commas, or lines) into its hosts and the entries that are not one. */
export function parseHosts(text: string): { hosts: string[]; invalid: string[] } {
  const hosts = new Set<string>();
  const invalid: string[] = [];
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const host = siteHost(entry);
    if (host) hosts.add(host);
    else invalid.push(entry);
  }
  return { hosts: [...hosts], invalid };
}

const whole = ({ min, max }: { min: number; max: number }) => z.int().min(min).max(max).optional();
const hosts = z
  .array(
    z.string().transform((value, context) => {
      const host = siteHost(value);
      if (host) return host;
      context.addIssue({ code: "custom", message: `Not a site: ${value.slice(0, 80)}` });
      return z.NEVER;
    }),
  )
  .max(MAX_TASK_HOSTS)
  .transform((list) => [...new Set(list)])
  .optional();

/** The limits a request changes; the ones it leaves out stay as they are. */
export const taskLimitChangesSchema = z
  .strictObject({
    cpus: whole(LIMIT_BOUNDS.cpus),
    memoryMb: whole(LIMIT_BOUNDS.memoryMb),
    storageMb: whole(LIMIT_BOUNDS.storageMb),
    agentMinutes: whole(LIMIT_BOUNDS.agentMinutes),
    testMinutes: whole(LIMIT_BOUNDS.testMinutes),
    agentHosts: hosts,
    testHosts: hosts,
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), {
    message: "Change at least one limit",
  });
export type TaskLimitChanges = Partial<TaskLimits>;

/** The sandbox size `edits` ask for, over a task's own. */
export function editedResources(own: ResourceLimits, edits: TaskLimitEdits = {}): ResourceLimits {
  const { cpus, memoryMb, storageMb } = edits;
  return {
    ...own,
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(storageMb !== undefined ? { storageMb } : {}),
  };
}

/** How long the tests of a task SelfBench builds may take, unless it is edited. */
const TEST_MINUTES = 30;

/** The longest agent and test times among `tasks`, in whole minutes, which bound every trial of a run. */
export function runMinutes(tasks: readonly { limits?: TaskLimitEdits }[]): {
  agentMinutes: number;
  testMinutes: number;
} {
  const longest = (field: "agentMinutes" | "testMinutes", unedited: number) =>
    Math.ceil(Math.max(...tasks.map((task) => task.limits?.[field] ?? unedited), 0)) || unedited;
  return {
    agentMinutes: longest("agentMinutes", AGENT_MINUTES),
    testMinutes: longest("testMinutes", TEST_MINUTES),
  };
}

/** One task's answer to a read or a change of limits: what it runs with now, or why not. */
type TaskRef = { runId: string; taskId: string };
export type TaskLimitsReply = TaskRef & ({ limits: TaskLimits; toml: string } | { error: string });
export type TaskLimitsResult = TaskRef & ({ changed: true } | { error: string });
