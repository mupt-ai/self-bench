import { conditionRunsOn, MAX_PAIRS, type RunBatchCondition } from "../../contracts/conditions.js";
import type { SavedHarness } from "../../db/saved-harnesses.js";
import type { Harness } from "../../gateway/routing.js";
import { BadRequestError } from "../../lib/http-error.js";
import { conditionUnmatched, type RunCondition, runCondition } from "../conditions.js";
import type { EvaluationDataset } from "../dataset.js";
import type { EvaluationInput } from "../types.js";

/** One thing a batch runs every configuration under: the baseline, or a pair. */
export interface ConditionRuns {
  /** None for the baseline, the tasks as they are. */
  condition?: RunCondition;
  /** The tasks it runs: as its environment built them, when it names one. */
  tasks: EvaluationInput["tasks"];
  /** The credential that serves its subagent model; the first that can, when none is named. */
  subagentCredentialId?: string;
}

export const NOTHING_TO_RUN = "Run the tasks as they are, or pick a harness or an environment";

/**
 * Every pair of the picked harnesses and environments, each list with "as it is" beside what was
 * picked, but for the tasks as they are with the harness as it is: the baseline, which runs apart.
 */
function pairs(selection: {
  harnesses?: readonly number[] | undefined;
  environments?: readonly number[] | undefined;
}): RunBatchCondition[] {
  const harnesses = [undefined, ...(selection.harnesses ?? [])];
  const environments = [undefined, ...(selection.environments ?? [])];
  return environments.flatMap((environment) =>
    harnesses.flatMap((saved) =>
      saved === undefined && environment === undefined
        ? []
        : [
            {
              ...(saved !== undefined ? { saved } : {}),
              ...(environment !== undefined ? { environment } : {}),
            },
          ],
    ),
  );
}

/**
 * What a batch runs every configuration under: the baseline, unless it was left out, and
 * each pair of its harnesses and environments, frozen as they are now. A saved harness is read
 * from the workspace and named with the environment beside it; a pair with an environment runs
 * each task that environment has ready, from its variant.
 *
 * For model rows that pick one saved harness (`row`), only that harness runs: on the tasks as they
 * are, unless they were left out, and in each environment. Rows that pick none run the baseline
 * and the environments alone.
 */
export async function runBatchConditions(
  selection: {
    harnesses?: readonly number[] | undefined;
    environments?: readonly number[] | undefined;
    conditions?: readonly RunBatchCondition[] | undefined;
    baseline?: boolean | undefined;
  },
  frozen: EvaluationInput["tasks"],
  known: {
    /** The workspace's saved harnesses, by id. */
    saved?: ((id: number) => Promise<SavedHarness | undefined>) | undefined;
    /** The scope's environments (EvaluationDataset.environment). */
    environments?: EvaluationDataset["environment"] | undefined;
  },
  /** The saved harness the model rows run, by id; none for rows on a harness as it is. */
  row?: number,
): Promise<ConditionRuns[]> {
  const original = selection.baseline !== false;
  const runs: ConditionRuns[] = original && row === undefined ? [{ tasks: frozen }] : [];
  const picks: RunBatchCondition[] =
    row === undefined
      ? [...pairs(selection), ...(selection.conditions ?? [])]
      : [
          ...(original ? [{ saved: row }] : []),
          ...(selection.environments ?? []).map((environment) => ({ saved: row, environment })),
        ];
  if (picks.length > MAX_PAIRS)
    throw new BadRequestError(
      `That is ${picks.length} harness and environment pairs; pick at most ${MAX_PAIRS}`,
    );
  for (const picked of picks) {
    let written: Parameters<typeof runCondition>[0];
    let subagentCredentialId: string | undefined;
    if ("name" in picked) {
      written = picked;
      subagentCredentialId = picked.subagent?.credentialId;
    } else {
      const saved = picked.saved === undefined ? undefined : await known.saved?.(picked.saved);
      if (picked.saved !== undefined && !saved)
        throw new BadRequestError(`No saved harness ${picked.saved} in this workspace`);
      // Named for its environment too once that is found, so results tell the two apart.
      written = {
        name: saved?.name ?? "",
        harness: saved?.agent,
        contract: saved?.contract,
        skills: saved?.skills ?? [],
        instructions: saved?.instructions,
        harnessOptions: saved?.harnessOptions,
        subagent: saved?.subagent && {
          catalogId: saved.subagent.catalogId,
          prompt: saved.subagent.prompt,
          thinking: saved.subagent.thinking,
        },
        environment: picked.environment,
      };
      // A credential named beside it, as older clients and retries do, serves in place of its own.
      if (saved?.subagent)
        subagentCredentialId = picked.subagentCredentialId ?? saved.subagent.credentialId;
    }
    let tasks = frozen;
    let environment: string | undefined;
    if (written.environment !== undefined) {
      const built = await known.environments?.(written.environment, frozen);
      const named = written.name || `Environment ${written.environment}`;
      if (!built) throw new BadRequestError(`${named}: no such environment in this repository`);
      if (built.tasks.length === 0)
        throw new BadRequestError(`${named}: no picked task is ready in ${built.name} yet`);
      ({ tasks, name: environment } = built);
      if (!("name" in picked))
        written = {
          ...written,
          name: written.name ? `${written.name} · ${built.name}` : built.name,
        };
    }
    runs.push({
      condition: runCondition(written, environment),
      tasks,
      ...(subagentCredentialId ? { subagentCredentialId } : {}),
    });
  }
  if (runs.length === 0) throw new BadRequestError(NOTHING_TO_RUN);
  const ids = runs.flatMap(({ condition }) => (condition ? [condition.id] : []));
  if (new Set(ids).size !== ids.length)
    throw new BadRequestError("Pick each harness and environment once");
  return runs;
}

/**
 * What each model row runs under, by the saved harness the row picks (none for a row on a harness
 * as it is), checked against the rows that picked it: some row must run each harness's agent, and
 * a harness with a subagent model needs a row on another model to work beside.
 */
export async function rowConditions(
  selection: Parameters<typeof runBatchConditions>[0] & {
    models: readonly {
      catalogId: string;
      harnesses: readonly Harness[];
      harness?: number | undefined;
    }[];
  },
  frozen: EvaluationInput["tasks"],
  known: Parameters<typeof runBatchConditions>[2],
): Promise<Map<number | undefined, ConditionRuns[]>> {
  const byRow = new Map<number | undefined, ConditionRuns[]>();
  for (const row of new Set(selection.models.map((model) => model.harness))) {
    const rows = selection.models.filter((model) => model.harness === row);
    const conditions = await runBatchConditions(selection, frozen, known, row);
    byRow.set(row, conditions);
    const picked = rows.flatMap((model) => model.harnesses);
    for (const { condition } of conditions) {
      const unmatched = condition && conditionUnmatched(condition, picked);
      if (unmatched) throw new BadRequestError(unmatched);
      // A row on the subagent model itself has nothing to delegate to, and is left out.
      const alone = rows.every(
        (model) =>
          model.catalogId === condition?.subagent?.catalogId ||
          !model.harnesses.some((harness) => conditionRunsOn(condition, harness)),
      );
      if (condition?.subagent && alone)
        throw new BadRequestError(
          `${condition.name} runs subagents on ${condition.subagent.catalogId}: pick another model for it to work beside`,
        );
    }
  }
  return byRow;
}
