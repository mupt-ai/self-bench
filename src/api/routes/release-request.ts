import { z } from "zod";
import type { ReleaseView } from "../../public/release-views.js";

const keys = z.array(z.string().min(1).max(4096)).max(500);
const selection = z.strictObject({
  exact: keys,
  add: keys,
  remove: keys,
  update: keys,
  all: z.boolean(),
  updateAll: z.boolean(),
});
export const releaseRequest = z
  .object({
    selection: selection.optional(),
    /** The rows to be public, by key; those public now when omitted. */
    settings: keys.min(1).optional(),
    /** Public rows to give their new score; the rest keep the one they have. */
    update: keys.optional(),
    /** Score on the published tasks, or on every task approved now. */
    tasks: z.enum(["published", "current"]).optional(),
    /** The line's head as the publisher saw it; null for a first publish. */
    head: z.uuid().nullable(),
    /** The fingerprint of the preview the publisher confirmed. */
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    /** Publish the tasks too, for anyone to browse and download on selfbench.dev. */
    publishTasks: z.boolean().optional(),
    /** Publish each setting's result and transcript on each task too; needs the tasks. */
    publishTrials: z.boolean().optional(),
    /** Publish the Model Summaries' sections on the public settings. */
    publishSummaries: z.boolean().optional(),
    /** Replace the public summaries with the latest report's. */
    updateSummaries: z.boolean().optional(),
  })
  .strict();
export type ReleaseRequest = z.infer<typeof releaseRequest>;

type Row = NonNullable<ReleaseView["preview"]["cohorts"]["current"]>["rows"][number];
export function chosen(values: z.infer<typeof selection>, rows: readonly Row[]) {
  const keys = new Set(rows.map((row) => row.key));
  const named = (given: string[]) => {
    const unknown = given.filter((key) => !keys.has(key));
    if (unknown.length) throw new Error(`not in the preview: ${unknown.join(", ")}`);
    return given;
  };
  const exact = named(values.exact);
  const [add, remove, update] = [named(values.add), named(values.remove), named(values.update)];
  const start =
    values.all === true
      ? rows.map((row) => row.key)
      : exact.length
        ? exact
        : rows.filter((row) => row.published).map((row) => row.key);
  const settings = [...new Set([...start, ...add, ...update])].filter(
    (key) => !remove.includes(key),
  );
  if (!settings.length)
    throw new Error("no settings to publish; name one with --add, or run `release unpublish`");
  const changed =
    values.updateAll === true ? rows.filter((row) => row.changed).map((row) => row.key) : [];
  return {
    settings,
    update: [...new Set([...update, ...changed])].filter((key) => settings.includes(key)),
  };
}
