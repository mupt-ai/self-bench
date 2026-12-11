import { z } from "zod";

/** One weighted criterion in a task's rubric (scalar score in [0, 1]). */
export interface RubricCriterion {
  readonly id: string;
  readonly weight: number;
  /** Criterion score in [0, 1]. */
  readonly score: number;
  readonly passed?: boolean;
  readonly detail?: string;
}

/** Structured scalar/rubric grading breakdown alongside Harbor's numeric rewards map. */
export interface TrialRubric {
  /** Weighted aggregate score in [0, 1]. */
  readonly score: number;
  /** Minimum aggregate score in (0, 1] required to count as passed (default 1). */
  readonly passThreshold: number;
  readonly passed: boolean;
  readonly criteria: readonly RubricCriterion[];
}

interface ScoredTrial {
  readonly rewards: Readonly<Record<string, number>>;
  readonly rubric?: TrialRubric;
}

/** Whether `value` is a valid normalized trial score in [0, 1] (binary 0/1 or scalar). */
export function isValidReward(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Normalized trial score in [0, 1], reading a structured rubric first, then Harbor's `reward`. */
export function trialScore(trial: ScoredTrial): number | undefined {
  if (trial.rubric && isValidReward(trial.rubric.score)) return trial.rubric.score;
  return isValidReward(trial.rewards.reward) ? trial.rewards.reward : undefined;
}

/** Whether a trial passed: its rubric verdict when present, else strict binary `reward === 1`. */
export function trialPassed(trial: ScoredTrial): boolean {
  return trial.rubric ? trial.rubric.passed : trial.rewards.reward === 1;
}

/** Computes a weighted scalar score and pass/fail verdict from rubric criteria. */
export function evaluateRubric(
  criteria: readonly RubricCriterion[],
  passThreshold = 1,
): TrialRubric {
  if (criteria.length === 0) throw new Error("Rubric must define at least one criterion");
  if (
    typeof passThreshold !== "number" ||
    !Number.isFinite(passThreshold) ||
    passThreshold <= 0 ||
    passThreshold > 1
  ) {
    throw new Error("Rubric passThreshold must be in (0, 1]");
  }
  const seen = new Set<string>();
  let weighted = 0;
  let totalWeight = 0;
  for (const criterion of criteria) {
    if (!criterion.id.trim()) throw new Error("Rubric criterion id must be non-empty");
    if (seen.has(criterion.id)) throw new Error(`Duplicate rubric criterion: ${criterion.id}`);
    seen.add(criterion.id);
    if (!Number.isFinite(criterion.weight) || criterion.weight <= 0)
      throw new Error(`Rubric criterion ${criterion.id} weight must be positive`);
    if (!isValidReward(criterion.score))
      throw new Error(`Rubric criterion ${criterion.id} score must be in [0, 1]`);
    weighted += criterion.weight * criterion.score;
    totalWeight += criterion.weight;
  }
  const score = Math.min(1, Math.max(0, weighted / totalWeight));
  return {
    score,
    passThreshold,
    // Guard against IEEE-754 rounding (e.g. 0.1 + 0.2 = 0.30000000000000004).
    passed: score + 1e-12 >= passThreshold,
    criteria: [...criteria],
  };
}

/** Projects a structured rubric onto Harbor's flat numeric rewards map. */
export function rubricRewards(rubric: TrialRubric): Record<string, number> {
  return {
    reward: rubric.score,
    ...Object.fromEntries(
      rubric.criteria.map((criterion) => [`rubric:${criterion.id}`, criterion.score]),
    ),
  };
}

const rubricFileSchema = z.object({
  passThreshold: z.number().gt(0).lte(1).optional(),
  criteria: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        weight: z.number().positive().default(1),
        score: z.number().min(0).max(1),
        passed: z.boolean().optional(),
        detail: z.string().max(4_000).optional(),
      }),
    )
    .min(1),
});

/** Parses `/logs/verifier/rubric.json` into a validated `TrialRubric`, or undefined if malformed. */
export function parseRubricFile(raw: string): TrialRubric | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const checked = rubricFileSchema.safeParse(parsed);
  if (!checked.success) return undefined;
  try {
    const criteria: RubricCriterion[] = checked.data.criteria.map((item) => ({
      id: item.id,
      weight: item.weight,
      score: item.score,
      ...(item.passed !== undefined ? { passed: item.passed } : {}),
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    }));
    return evaluateRubric(criteria, checked.data.passThreshold ?? 1);
  } catch {
    return undefined;
  }
}
