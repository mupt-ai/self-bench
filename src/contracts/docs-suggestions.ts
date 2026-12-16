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
export const EXCERPT_LIMIT = 24000;
export const NO_SUGGESTIONS =
  "No tasks found in these docs. Select different files or write your own task.";
