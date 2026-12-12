import type { Dispatch, SetStateAction } from "react";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { EvaluationRun } from "./api";
import { dollars } from "./benchmark";
import type { AcceptedTask } from "./RepoRuns";
import { MeanScore } from "./ResultScores";
import { BatchHeading, ResultGroupRows, startersOf } from "./ResultsBatchRows";
import { resultStates } from "./ResultsFilters";
import { ConfigurationName, NoValue, ResultsStatus } from "./ResultsMarks";
import { DoneCell } from "./ResultsTaskRows";
import { BATCH_INDENT, CONFIGURATION_CHEVRON, Elbow, Toggle } from "./ResultsTree";
import { RunMissing } from "./RunMissing";
import { missingTasks, withMissing } from "./results-coverage";
import type { Configuration, TaskResult } from "./results-model";
import { blockedNote, configurationName, momentLabel } from "./results-presentation";
import { nextOrder, type ResultsView } from "./results-view";

/** Runs listed when a configuration opens; more show a few at a time. */
const FIRST_RUNS = 5;
const MORE_RUNS = 10;

const flipped = <T,>(list: readonly T[], item: T) =>
  list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item];

/**
 * A configuration's summary and, while it's open, its runs, newest first.
 */
export function ConfigurationRows({
  configuration,
  showScores = false,
  accepted,
  view,
  setView,
  onOpenTask,
  baseUrl,
  pages,
  credentials,
  onChanged,
  onRetryStarted,
}: {
  configuration: Configuration;
  showScores?: boolean;
  /** Accepted tasks for the configuration's coverage count. */
  accepted: readonly AcceptedTask[] | undefined;
  view: ResultsView;
  setView: Dispatch<SetStateAction<ResultsView>>;
  onOpenTask(result: TaskResult): void;
  baseUrl?: string;
  /** Where the scope's pages live, for the batch a retry starts. */
  pages?: string;
  /** The org's saved credentials, for a retry's sandbox. */
  credentials?: readonly CredentialInfo[];
  onChanged?(run: EvaluationRun): void;
  onRetryStarted?(batchId: string): void;
}) {
  const open = view.configurations.includes(configuration.key);
  const missing = missingTasks(configuration, accepted);
  const runs = [...configuration.batches].reverse();
  const limit = view.runLimits[configuration.key] ?? FIRST_RUNS;
  const earlier = runs.length - limit;
  const blocked = blockedNote(configuration.latest);
  // The open state, result filter and sort of one group of results, by its key.
  const group = (key: string) => ({
    open: view.batches.includes(key),
    shown: new Set(view.shown[key] ?? resultStates),
    sort: view.sorts[key],
    onToggle: () => setView((current) => ({ ...current, batches: flipped(current.batches, key) })),
    onToggleOutcome: (outcome: TaskResult["outcome"]) =>
      setView((current) => ({
        ...current,
        shown: { ...current.shown, [key]: flipped(current.shown[key] ?? resultStates, outcome) },
      })),
    onSort: (by: "time" | "cost") =>
      setView((current) => {
        const { [key]: sort, ...sorts } = current.sorts;
        const next = nextOrder(sort, by);
        return { ...current, sorts: next ? { ...sorts, [key]: next } : sorts };
      }),
    onOpenTask,
  });
  return (
    <>
      <tr className="bg-card">
        <td className="relative pl-10!">
          <Toggle
            open={open}
            chevron={CONFIGURATION_CHEVRON}
            label={`${open ? "Hide" : "Show"} Runs for ${configurationName(configuration)}`}
            title={`${open ? "Hide" : "Show"} Runs`}
            onToggle={() =>
              setView((current) => ({
                ...current,
                configurations: flipped(current.configurations, configuration.key),
              }))
            }
          />
          <ConfigurationName configuration={configuration} />
        </td>
        <td>
          <ResultsStatus results={[...configuration.latest, ...configuration.underway]} />
        </td>
        <td className="truncate text-xs text-muted-foreground">
          {startersOf(configuration.latest)}
        </td>
        {/* Out of every accepted task, so a configuration that ran only some shows it. */}
        <DoneCell
          finished={configuration.finished}
          total={configuration.latest.length + missing.length}
          counts={withMissing(configuration.counts, missing)}
        />
        <td className="text-right tabular-nums">
          {configuration.passRate === undefined ? (
            <NoValue width={3} />
          ) : (
            `${configuration.passRate.toFixed(0)}%`
          )}
          {showScores && (
            <MeanScore
              trials={configuration.latest.map(({ trial }) => trial)}
              total={configuration.latest.length + missing.length}
            />
          )}
          {blocked && <span className="block text-xs text-muted-foreground">{blocked}</span>}
        </td>
        <td className="text-right tabular-nums">
          {configuration.costPerTask === undefined ? (
            <NoValue width={6} />
          ) : (
            dollars(configuration.costPerTask)
          )}
        </td>
      </tr>
      {open && accepted && baseUrl && pages && (
        <RunMissing
          url={baseUrl}
          pages={pages}
          tasks={accepted}
          compact
          setting={{
            harness: configuration.harness,
            runs: configuration.batches.flatMap((batch) =>
              batch.results.map((result) => result.run),
            ),
          }}
        />
      )}
      {open &&
        runs
          .slice(0, limit)
          .map((batch) => (
            <ResultGroupRows
              key={batch.id}
              name={`the ${momentLabel(batch.createdAt)} Run`}
              heading={<BatchHeading batch={batch} />}
              results={batch.results}
              showScores={showScores}
              run={batch.results[0]?.run}
              {...(baseUrl ? { baseUrl } : {})}
              {...(pages ? { pages } : {})}
              {...(credentials ? { credentials } : {})}
              {...(onChanged ? { onChanged } : {})}
              {...(onRetryStarted ? { onRetryStarted } : {})}
              {...group(`${configuration.key}\n${batch.id}`)}
            />
          ))}
      {open && earlier > 0 && (
        <tr className="bg-muted/30">
          <td colSpan={6} className={`relative ${BATCH_INDENT}`}>
            <Elbow />
            <button
              type="button"
              className="rounded-md border border-input bg-card px-2.5 py-1 text-xs font-medium transition-colors hover:border-foreground/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() =>
                setView((current) => ({
                  ...current,
                  runLimits: { ...current.runLimits, [configuration.key]: limit + MORE_RUNS },
                }))
              }
            >
              Show {Math.min(MORE_RUNS, earlier)} Earlier Run
              {Math.min(MORE_RUNS, earlier) === 1 ? "" : "s"}
            </button>
            <span className="ml-3 text-xs text-muted-foreground">{earlier} more in all</span>
          </td>
        </tr>
      )}
    </>
  );
}
