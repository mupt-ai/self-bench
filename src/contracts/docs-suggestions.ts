import { z } from "zod";
import { difficultySchema } from "./common.js";

// A suggestion is prose, never a command, a path selection, or permission to run anything.
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const docsSuggestions = z.strictObject({
  suggestions: z
    .array(
      z.strictObject({
        title: line(120),
        description: line(800),
        difficulty: difficultySchema,
      }),
    )
    .min(1)
    .max(5),
});
export type DocsIdea = z.infer<typeof docsSuggestions>["suggestions"][number];
export const EXCERPT_LIMIT = 24000;
