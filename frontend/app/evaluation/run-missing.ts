import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import { dariRouterId } from "../../../src/db/credential-endpoints";
import type { CredentialInfo } from "../../../src/db/credentials";
import { recordedModelLabel } from "../../../src/evaluation/model-label";
import { harnessLabel } from "../../../src/gateway/routing";
import type { EvaluationRun, Harness } from "../../shared/api/evaluation";
import { thinkingLabel } from "./run-presentation";
import { conditionFields, type RetrySelection } from "./run-retry";

type TaskKey = { runId: string; taskId: string };

/** One setting the scope has already run, and the tasks it has no completed result on. */
interface MissingSetting {
  /** Model, harness and reasoning, as the Results page names them. */
  label: string;
  harness: Harness;
  missing: number;
}

/** What Run Missing would start: the settings with gaps, and the batches that fill them. */
export interface MissingWork {
  settings: MissingSetting[];
  /** Trials the batches run: each setting's missing tasks. */
  trials: number;
  /** One per set of settings with the same gaps, of at most twelve models each. */
  selections: RetrySelection[];
}

/** The most models one batch takes (runBatchSchema). */
const MODELS_PER_BATCH = 12;

/** A setting among runs: model, its typed name if custom, reasoning and harness, and a credential. */
interface Setting {
  catalogId: string;
  customModel?: string;
  credentialId: string;
  thinking?: EvaluationRun["thinking"];
  /** A Dari router the setting runs on, when not the default one. */
  router?: { id: string; name: string };
  harness: Harness;
  label: string;
  done: Set<string>;
}

/**
 * The batches that give every setting the scope has run a completed result on every task it
 * can use now, as each setting ran before: its model, reasoning and model credential, on the
 * newest run's sandbox. A setting run with several model credentials uses its newest that still
 * exists, and one with none left is left out, as is a run before runs recorded credentials.
 * Undefined when nothing is missing.
 */
export function missingWork(
  runs: readonly EvaluationRun[],
  tasks: readonly TaskKey[],
  credentials: readonly (Pick<CredentialInfo, "id" | "kind" | "endpoint"> &
    Partial<Pick<CredentialInfo, "name">>)[],
  /** A fresh batch id, asked for once per batch. */
  newId: () => string,
  sandboxCredentialId?: string,
  /** Only the settings these runs ran on one harness, as one configuration's Run Missing does. */
  scope?: { harness: Harness; runIds: ReadonlySet<string> },
): MissingWork | undefined {
  const usable = new Set(credentials.map((credential) => credential.id));
  const settings = new Map<string, Setting>();
  const live = runs
    .filter((run) => !run.deletedAt && run.credentials)
    // Oldest first, so a setting run with several credentials keeps its newest usable one.
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  for (const run of live) {
    if (scope && !scope.runIds.has(run.id)) continue;
    const credentialId = run.credentials?.modelCredentialId ?? "";
    const customModel = run.model === "custom" ? run.modelName.replace(/^[^/]+\//, "") : undefined;
    // A Dari router is a setting of its own. It is the router the credential names now, as the
    // server derives it when the batch saves, so runs before runs recorded routers group with
    // the newer ones on the same credential; the run's recorded name labels it when it has one.
    const credentialOf = credentials.find((credential) => credential.id === credentialId);
    const routerId =
      credentialOf?.kind === "dari"
        ? dariRouterId(credentialOf.endpoint)
        : run.credentials?.provider === "dari"
          ? run.router?.id
          : undefined;
    // The credential's name is current; a run's recorded one is only a fallback, for a deleted key.
    const router = routerId
      ? {
          id: routerId,
          name:
            (credentialOf?.kind === "dari" ? credentialOf.name : undefined) ??
            (run.router?.id === routerId ? run.router.name : routerId),
        }
      : undefined;
    for (const harness of run.harnesses) {
      if (scope && harness !== scope.harness) continue;
      // A setting is its model, reasoning, harness and router, whatever credential reached the
      // model, as the server tells configurations apart (completedConfigurationTasks).
      const key = JSON.stringify([run.model, customModel, run.thinking, harness, router?.id]);
      const setting = settings.get(key) ?? {
        catalogId: run.model,
        ...(customModel ? { customModel } : {}),
        credentialId: "",
        ...(run.thinking ? { thinking: run.thinking } : {}),
        ...(router ? { router: { id: router.id, name: router.name } } : {}),
        harness,
        label: [
          router ? `${recordedModelLabel(run)} (${router.name})` : recordedModelLabel(run),
          harnessLabel(harness),
          ...(run.thinking ? [thinkingLabel(run.thinking)] : []),
        ].join(" · "),
        done: new Set<string>(),
      };
      if (credentialId === "managed-model" || usable.has(credentialId))
        setting.credentialId = credentialId;
      settings.set(key, setting);
      // A trial still going counts as done: running it again would run it twice.
      for (const trial of run.trials)
        if (trial.harness === harness && trial.status !== "failed")
          setting.done.add(evaluationTaskKey(trial.runId, trial.taskId));
    }
  }
  const keys = tasks.map((task) => evaluationTaskKey(task.runId, task.taskId));
  // A setting none of whose credentials remain is left out.
  const gaps = [...settings.values()]
    .filter((setting) => setting.credentialId)
    .map((setting) => ({ setting, missing: keys.filter((key) => !setting.done.has(key)) }))
    .filter((gap) => gap.missing.length > 0);
  if (gaps.length === 0) return undefined;
  const newest = live.at(-1);
  // A configuration's runs share one condition and subagent, so its Run Missing runs them under it.
  const template = scope ? live.filter((run) => scope.runIds.has(run.id)).at(-1) : undefined;
  const sandboxId = sandboxCredentialId ?? newest?.credentials?.sandboxCredentialId ?? "";
  const kind = credentials.find((credential) => credential.id === sandboxId)?.kind;
  const judgeCredentialId = newest?.credentials?.judgeCredentialId;
  // A batch runs each of its models on all its tasks, and skips only completed trials, so
  // settings with the same gaps go together: none runs a task it has, or is still running.
  const byGaps = new Map<string, Map<string, RetrySelection["models"][number]>>();
  for (const { setting, missing } of gaps) {
    const models = byGaps.get(missing.join("\n")) ?? new Map();
    // Harnesses share an entry only on one credential: a sign-in serves its own harness alone.
    const key = JSON.stringify([
      setting.catalogId,
      setting.customModel,
      setting.thinking,
      setting.router?.id,
      setting.credentialId,
    ]);
    const entry = models.get(key) ?? {
      catalogId: setting.catalogId,
      ...(setting.customModel ? { customModel: setting.customModel } : {}),
      credentialId: setting.credentialId,
      ...(setting.thinking ? { thinking: setting.thinking } : {}),
      // A run that named its subagent model on its row, before conditions did, runs it so.
      ...(template?.subagent && !template.condition?.subagent
        ? {
            subagent: {
              catalogId: template.subagent.catalogId,
              credentialId: template.subagent.credentialId,
            },
          }
        : {}),
      harnesses: [],
    };
    entry.harnesses.push(setting.harness);
    models.set(key, entry);
    byGaps.set(missing.join("\n"), models);
  }
  const selections = [...byGaps].flatMap(([missingKeys, models]) => {
    const missing = new Set(missingKeys.split("\n"));
    const entries = [...models.values()];
    return Array.from(
      { length: Math.ceil(entries.length / MODELS_PER_BATCH) },
      (_, index): RetrySelection => ({
        id: newId(),
        models: entries.slice(index * MODELS_PER_BATCH, (index + 1) * MODELS_PER_BATCH),
        sandbox: sandboxId === "managed-sandbox" ? "managed" : (kind ?? newest?.sandbox ?? ""),
        sandboxCredentialId: sandboxId,
        // Only the key: the server takes nothing else, such as a group task's repository.
        tasks: tasks
          .filter((task) => missing.has(evaluationTaskKey(task.runId, task.taskId)))
          .map(({ runId, taskId }) => ({ runId, taskId })),
        ...(judgeCredentialId ? { judgeCredentialId } : {}),
        skipCompleted: true,
        ...(template ? conditionFields(template) : {}),
      }),
    );
  });
  return {
    settings: gaps.map(({ setting, missing }) => ({
      label: setting.label,
      harness: setting.harness,
      missing: missing.length,
    })),
    trials: gaps.reduce((sum, gap) => sum + gap.missing.length, 0),
    selections,
  };
}
