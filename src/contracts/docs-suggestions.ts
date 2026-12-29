import { z } from "zod";
import { difficultySchema } from "./common.js";

// Collapse model line wrapping for terminal display, but don't allow escape sequences.
const line = (max: number) =>
  z
    .string()
    .transform((text) => text.trim().replace(/\s+/gu, " "))
    .pipe(
      z
        .string()
        .min(1)
        .max(max)
        .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    );
const idea = z.strictObject({
  title: line(120),
  description: line(800),
  difficulty: difficultySchema,
});
export const docsSuggestions = z.strictObject({ suggestions: z.array(idea).max(5) });
// Once edited, a description is a user scenario, including paragraphs and code blocks.
export const editedIdeas = z
  .array(idea.extend({ description: z.string().trim().min(1).max(14000) }))
  .min(1)
  .max(5);
export type DocsIdea = z.infer<typeof idea>;
export const coverageSchema = z.object({
  files: z.int().positive(),
  skipped: z.int().nonnegative(),
  sampled: z.int().nonnegative(),
  batches: z.int().nonnegative(),
});
export function coverageText(job: SuggestionJob) {
  const c = job.coverage;
  return c
    ? `${c.files.toLocaleString()} files · ${c.batches} batches · ${c.sampled} excerpted · ${c.skipped} binary or empty files skipped`
    : job.fileCount
      ? `${job.fileCount.toLocaleString()} files`
      : "Selected docs";
}

export const NO_SUGGESTIONS =
  "No tasks found in these docs. Select different files or write your own task.";

export const suggestionJob = z.object({
  id: z.uuid(),
  repo: z.string(),
  paths: z.string(),
  fileCount: z.int().nonnegative(),
  coverage: coverageSchema.optional(),
  model: z.string(),
  sandbox: z.string(),
  createdAt: z.number(),
  version: z.int().positive(),
  status: z.enum(["queued", "reading", "ready", "failed"]),
  error: z.string().optional(),
  suggestions: editedIdeas.or(z.tuple([])),
  taskRuns: z.array(z.string()).optional(),
  submitted: z.array(z.number()),
  pending: z.array(z.number()),
});
export type SuggestionJob = z.infer<typeof suggestionJob>;

export const docsSuggestionJobPrefix = (orgId: number, repoId: number) =>
  `organizations/${orgId}/docs-jobs/${repoId}/`;

export const docsSuggestionJobPath = (key: { orgId: number; repoId: number; id: string }) =>
  docsSuggestionJobPrefix(key.orgId, key.repoId) + key.id;
