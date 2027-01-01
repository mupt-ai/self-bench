import { z } from "zod";
import type { ReviewSeverity } from "../scoring.js";

const findingSchema = z.strictObject({
  path: z.string().min(1).max(1500).refine(isReviewPath),
  line: z.int().positive(),
  mechanism: z.string().min(1).max(1500).refine(notBlank),
  impact: z.string().min(1).max(1500).refine(notBlank),
  evidence: z.string().min(1).max(1500).refine(notBlank),
});

export type ReviewFinding = z.infer<typeof findingSchema>;

/** Private: includes causal evidence, with no severity inferred for historical cases. */
export interface ReviewBug extends ReviewFinding {
  title?: string;
  id: string;
  severity?: ReviewSeverity;
}

/** Read-only shape for stored legacy results. Never used to score a new attempt. */
interface ReviewDecision {
  finding: number;
  verdict: "hit" | "near_miss" | "novel" | "false_positive" | "unjudged" | "duplicate";
  bugId: string | null;
  span: string;
  quote: string;
  reason: string;
  code?: string;
}

export interface LegacyReviewScore {
  protocol: "review-spans-v2";
  valid: boolean;
  findings: ReviewFinding[];
  decisions: ReviewDecision[];
  matched: number;
  total: number;
  recall: number;
  confirmedFalsePositives: number;
  novel: number;
  unjudged: number;
  duplicates: number;
  nearMisses: number;
  costUsd: number | null;
  latencyMs: number;
}

export const REVIEW_PROMPT = `Review this pull request for concrete functional regressions the change introduced or made reachable. Report each distinct bug once, even if it is minor. Identify the code path, triggering input/state, root cause and observable consequence. Ground it in specific code. Do not identify yourself. Omit style, test requests, general risk and speculation.
Return only a JSON object {"findings":[{"path":"src/example.ts","line":12,"mechanism":"trigger and root cause","impact":"observable failure","evidence":"specific code supporting the claim"}]}. Use repository-relative paths, positive 1-based lines in the proposed tree, at most 20 comments and 1500 characters per text field. Return {"findings":[]} if none.`;

function notBlank(value: string) {
  return value.trim().length > 0;
}

function isReviewPath(path: string) {
  return (
    notBlank(path) &&
    !/[\p{Cc}\\]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

const reviewSchema = z.strictObject({ findings: z.array(findingSchema).max(20) });
export const reviewSeveritySchema = z.enum(["P0", "P1", "P2"]);
export const bugTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n]+$/);
export const rubricBugSchema = findingSchema
  .extend({
    id: z.string().min(1).max(256).refine(notBlank),
    title: bugTitleSchema.optional(),
    severity: reviewSeveritySchema,
  })
  .loose();

export function parseReviewJson(raw: string): unknown {
  if (raw.length > 160_000) throw new Error("Review response too long.");
  try {
    return JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
  } catch {
    throw new Error("Expected a JSON response.");
  }
}

export function parseReview(raw: string): ReviewFinding[] {
  const review = reviewSchema.safeParse(parseReviewJson(raw));
  if (!review.success) throw new Error("Invalid review findings.");
  return review.data.findings;
}
