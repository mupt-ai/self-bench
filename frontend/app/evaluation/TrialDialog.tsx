import { useCallback, useEffect, useRef, useState } from "react";
import { findModel } from "../../../src/contracts/models";
import type { LiveTrial } from "../../../src/contracts/trial-activity";
import { recordedModelLabel } from "../../../src/evaluation/model-label";
import { trialMinutes } from "../../../src/evaluation/trials/attempt-minutes";
import { harnessLabel } from "../../../src/gateway/routing";
import {
  type EvaluationRun,
  type EvaluationTrial,
  evaluationRequest,
} from "../../shared/api/evaluation";
import { dollars } from "../../shared/evaluation/benchmark";
import { TrialDetails } from "../../shared/evaluation/TrialDetails";
import { Notice } from "../../shared/ui/ui";
import { Dialog, DialogHeader } from "../primitives/Dialog";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useSession } from "../session";
import { feedbackLink } from "../task/feedback-link";
import { FailureExplanationForm } from "./FailureExplanationForm";
import { LiveTrialActivity } from "./LiveTrialActivity";
import { TrialScoreBreakdown } from "./ResultScores";
import { OutcomeCircle } from "./ResultsMarks";
import { outcomeOf } from "./results-model";
import { routeLabel, taskParts } from "./results-presentation";
import { gradedScore, hasScalarScore } from "./results-scores";
import { thinkingLabel } from "./run-presentation";
import { useFailureExplanation } from "./useFailureExplanation";

type TrialIdentity = Pick<EvaluationTrial, "runId" | "taskId" | "harness">;
const sameTrial = (a: TrialIdentity, b: TrialIdentity) =>
  a.runId === b.runId && a.taskId === b.taskId && a.harness === b.harness;

/**
 * The task's own page, which the dialog opens in a new tab. A benchmark's tasks are known by name
 * alone; a repository's by batch and name.
 */
export const taskPage = (
  pages: string,
  { runId, taskId }: Pick<EvaluationTrial, "runId" | "taskId">,
) =>
  isPublicPages(pages)
    ? `${pages}/tasks/${taskId}`
    : `${pages}/tasks/${encodeURIComponent(runId)}/${encodeURIComponent(taskId)}`;

/** A public benchmark's pages: its tasks come from a registry, so feedback cannot revise them. */
const isPublicPages = (pages: string) => pages.startsWith("/public/");

/** Pages whose tasks have their own page to give feedback on: a repository's or a custom benchmark's. */
export const isRevisablePages = (pages: string) =>
  pages.startsWith("/repos/") || pages.startsWith("/custom/") || pages.startsWith("/docs-checks/");

/** The model's catalog name, or a custom endpoint's typed name, as the table names it. */
function modelName(run: EvaluationRun): string {
  if (run.model === "custom") return run.modelName.replace(/^openai\//, "");
  return findModel(run.model)?.label ?? recordedModelLabel(run);
}

/**
 * One task's trial in a dialog: what ran it, its result, and its transcript. The run list leaves
 * transcripts and logs out, so unless `loaded` says the run is complete, the dialog fetches it,
 * and keeps it fresh while it runs. A trial that failed its tests without an explanation offers
 * Explain Failure where the server can explain it (useFailureExplanation).
 */
export function TrialDialog(props: TrialDialogProps) {
  const { run, trial, baseUrl } = props;
  return (
    <TrialDialogContent
      key={`${baseUrl}/${run.id}/${trial.runId}/${trial.taskId}/${trial.harness}`}
      {...props}
    />
  );
}

type TrialDialogProps = {
  run: EvaluationRun;
  trial: EvaluationTrial;
  /** Whether `run` already has every trial's transcript and logs. */
  loaded?: boolean;
  showScores?: boolean;
  baseUrl: string;
  /** Where the run's pages live: `/repos/<owner>/<name>`, or `/benchmarks`. */
  pages: string;
  onClose(): void;
  /** The run, once it carries the explanation this dialog asked for. */
  onExplained?(run: EvaluationRun): void;
};

function TrialDialogContent({
  run: known,
  trial: chosen,
  loaded = false,
  showScores = false,
  baseUrl,
  pages,
  onClose,
  onExplained,
}: TrialDialogProps) {
  const close = useRef<HTMLButtonElement>(null);
  const { session } = useSession();
  const { runId, taskId, harness, status } = chosen;
  const tryLive = status === "queued" || status === "running";
  const [activity, setActivity] = useState<LiveTrial>();
  const [fetched, setFetched] = useState<EvaluationRun>();
  const [explained, setExplained] = useState<EvaluationRun>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (loaded) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const detail = `${baseUrl}/${encodeURIComponent(known.id)}`;
    const activityUrl = `${detail}?${new URLSearchParams({ activity: "1", runId, taskId, harness })}`;
    const refresh = async () => {
      try {
        if (tryLive) {
          const live = await evaluationRequest<LiveTrial>(activityUrl);
          if (disposed) return;
          if (live.phase !== "finished") {
            setActivity(live);
            timer = setTimeout(() => void refresh(), 3000);
            return;
          }
        }
        const run = await evaluationRequest<EvaluationRun>(detail);
        if (!disposed) {
          setActivity(undefined);
          setFetched(run);
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : "Could not load the run");
      }
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [loaded, baseUrl, known.id, runId, taskId, harness, tryLive]);
  const run = explained ?? (loaded ? known : fetched);
  const trial = run?.trials.find((entry) => sameTrial(entry, chosen)) ?? chosen;
  const explanation = useFailureExplanation({
    baseUrl,
    evaluationId: known.id,
    trial,
    enabled: !!run && session.status === "signed-in",
    onExplained: useCallback(
      (latest: EvaluationRun) => {
        setExplained(latest);
        onExplained?.(latest);
      },
      [onExplained],
    ),
  });
  const numeric = showScores || hasScalarScore(trial);
  const task = taskParts(trial.taskId);
  const minutes = trial.finishedAt ? trialMinutes(trial) : undefined;
  return (
    <Dialog
      initialFocus={close}
      onDismiss={onClose}
      size="wide"
      className="min-w-0 font-sans [&_header_h2]:break-words"
      aria-labelledby="trial-title"
      // The app's dialogs ignore Escape (closedby="none"); this one closes on it.
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <DialogHeader
        title={
          <>
            {task.name}
            {task.title && (
              <span className="ml-2 text-base font-normal text-muted-foreground">{task.title}</span>
            )}
          </>
        }
        titleId="trial-title"
        description={[
          modelName(known),
          thinkingLabel(known.thinking),
          harnessLabel(trial.harness),
          routeLabel(known),
        ].join(" · ")}
        onClose={onClose}
        closeRef={close}
      />
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-border px-4 py-3 text-sm sm:px-6">
        {(activity || !numeric || gradedScore(trial) === undefined) && (
          <OutcomeCircle
            outcome={
              activity ? (activity.phase === "queued" ? "queued" : "running") : outcomeOf(trial)
            }
          />
        )}
        {minutes !== undefined && (
          <span className="font-mono text-xs text-muted-foreground">
            {Math.max(1, Math.round(minutes))} min
          </span>
        )}
        {trial.apiCostUsd !== undefined && (
          <span className="font-mono text-xs text-muted-foreground">
            {dollars(trial.apiCostUsd)}
          </span>
        )}
        <a
          className="ml-auto text-sm font-medium underline decoration-foreground/25 underline-offset-4 hover:decoration-foreground"
          href={taskPage(pages, trial)}
          target="_blank"
          rel="noopener"
        >
          View Task
        </a>
        {isRevisablePages(pages) && (
          <a
            className="text-sm font-medium underline decoration-foreground/25 underline-offset-4 hover:decoration-foreground"
            href={feedbackLink(taskPage(pages, trial))}
            target="_blank"
            rel="noopener"
          >
            Give Feedback
          </a>
        )}
      </div>
      {!activity && numeric && <TrialScoreBreakdown trial={trial} />}
      <div className="min-w-0 p-4 sm:p-6">
        {explanation.offered && (
          <FailureExplanationForm
            key={`${baseUrl}/${known.id}/${trial.runId}/${trial.taskId}/${trial.harness}`}
            baseUrl={baseUrl}
            explaining={explanation.explaining}
            onExplain={explanation.explain}
          />
        )}
        {explanation.reason && (
          <p className="mb-4 text-sm text-muted-foreground">{explanation.reason}</p>
        )}
        {explanation.error && <Notice className="mb-4">{explanation.error}</Notice>}
        {error ? (
          <Notice>{error}</Notice>
        ) : activity ? (
          <LiveTrialActivity activity={activity} />
        ) : run ? (
          <TrialDetails
            trial={trial}
            active={trial.status === "queued" || trial.status === "running"}
            agentMinutes={trial.agentMinutes ?? run.agentMinutes}
            artifactUrl={(name) =>
              `${baseUrl}/${run.id}/artifacts?name=${encodeURIComponent(name)}`
            }
          />
        ) : (
          <ListSkeleton label="Loading Transcript" />
        )}
      </div>
    </Dialog>
  );
}
