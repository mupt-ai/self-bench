import {
  LIMIT_BOUNDS,
  MAX_TASK_HOSTS,
  parseHosts,
  type TaskLimitChanges,
  type TaskLimits,
} from "../../../../src/contracts/task-limits";

export type NumberField = keyof typeof LIMIT_BOUNDS;
export type HostField = "agentHosts" | "testHosts";
type Field = NumberField | HostField;

/** What a person typed, by field; a field nobody touched is absent, and stays as it is. */
export type Draft = Partial<Record<Field, string>>;

/** Shown units: memory and disk are kept in MiB and edited in GB. */
const SCALE: Record<NumberField, number> = {
  cpus: 1,
  memoryMb: 1024,
  storageMb: 1024,
  agentMinutes: 1,
  testMinutes: 1,
};
const isNumber = (field: Field): field is NumberField => field in SCALE;

/** A limit as its control shows it. */
function shown(field: Field, limits: TaskLimits): string {
  if (!isNumber(field)) return limits[field].join("\n");
  return String(Number((limits[field] / SCALE[field]).toFixed(2)));
}

/** The value every task has for `field`; undefined when they differ. */
export function shared(field: Field, tasks: readonly TaskLimits[]): string | undefined {
  const [first, ...rest] = tasks.map((limits) => shown(field, limits));
  return rest.every((value) => value === first) ? first : undefined;
}

export const bounds = (field: NumberField) => ({
  min: LIMIT_BOUNDS[field].min / SCALE[field],
  max: LIMIT_BOUNDS[field].max / SCALE[field],
});

/** Why what was typed in `field` can't be saved. */
export function problem(field: Field, typed: string | undefined): string | undefined {
  if (typed === undefined) return undefined;
  if (isNumber(field)) {
    const { min, max } = bounds(field);
    const value = Number(typed);
    return typed.trim() && Number.isInteger(value) && value >= min && value <= max
      ? undefined
      : `Enter a whole number from ${min} to ${max}.`;
  }
  const { hosts, invalid } = parseHosts(typed);
  if (invalid.length > 0)
    return `Not a site: ${invalid.join(", ")}. Name sites such as example.com.`;
  return hosts.length > MAX_TASK_HOSTS ? `List up to ${MAX_TASK_HOSTS} sites.` : undefined;
}

/** The limits `draft` sets, once every field of it is valid. */
export function changesOf(draft: Draft): TaskLimitChanges {
  const changes: TaskLimitChanges = {};
  for (const [name, typed] of Object.entries(draft)) {
    const field = name as Field;
    if (isNumber(field)) changes[field] = Number(typed) * SCALE[field];
    else changes[field] = parseHosts(typed).hosts;
  }
  return changes;
}

/** Whether `changes` would give a task with `limits` anything it doesn't have. */
export function differs(limits: TaskLimits, changes: TaskLimitChanges): boolean {
  return (Object.keys(changes) as Field[]).some(
    (field) => String(changes[field]) !== String(limits[field]),
  );
}
