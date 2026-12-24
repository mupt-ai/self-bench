import { z } from "zod";

const keys = z.array(z.string().min(1).max(4096)).max(500);
export const releaseRequest = z
  .object({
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
