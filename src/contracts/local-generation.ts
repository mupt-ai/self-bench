import { z } from "zod";

/** Native Claude Code aliases track the current model in the selected family. */
export const localModels = ["fable", "opus"] as const;
export const localModelSchema = z.enum(localModels);
const localStageSchema = z.enum(["discovery", "authoring", "review"]);
// Seven 120k-code-unit files, up to six UTF-8 bytes per escaped JSON code unit,
// plus the command envelope. Also bounds a review containing the previous draft.
export const localPayloadLimit = 6 * 1024 * 1024;
export const localTransferTimeout = 90_000;
export const localAttemptSchema = z.object({
  id: z.uuid(),
  stage: localStageSchema,
  model: localModelSchema,
  prompt: z.string().min(1).max(localPayloadLimit),
  schema: z.record(z.string(), z.unknown()),
});
export type LocalAttempt = z.infer<typeof localAttemptSchema>;

const file = z.string().min(1).max(120_000);
const prose = z.string().min(1).max(4_000);
export const localOutputs = {
  discovery: z.strictObject({ pullRequests: z.array(z.number().int().positive()).max(50) }),
  authoring: z.strictObject({
    "instruction.md": file,
    Dockerfile: file,
    "smoke.sh": file,
    "run-tests.sh": file,
    "test.patch": file,
    "gold.patch": file,
    "services.sh": z.string().max(120_000),
  }),
  review: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("accepted"), reason: prose }),
    z.strictObject({ kind: z.literal("rejected"), reason: prose }),
    z.strictObject({ kind: z.literal("suggestions"), summary: prose, suggestions: prose }),
  ]),
};
