import { AGENT_MINUTES } from "../../../src/contracts/agent-limit";
import { findModel } from "../../../src/contracts/models";
import type { EvaluationTrial } from "../api/evaluation";
import { capturedDocuments } from "./captured-documents";
import { TokenCosts } from "./TokenCosts";

const ROLE_LABELS: Record<string, string> = {
  agent: "Agent",
  assistant: "Assistant",
  user: "User",
  system: "System",
  tool: "Tool",
};
const roleLabel = (role: string) => ROLE_LABELS[role] ?? role;

/**
 * What TrialDetails shows of a trial. The app has whole trials; selfbench.dev shows published
 * ones (`PublishedTrial`), which carry no error, Harbor output, or artifacts, so those parts are
 * left out there.
 */
export type TrialTranscript = Pick<EvaluationTrial, "steps"> &
  Partial<
    Pick<
      EvaluationTrial,
      | "error"
      | "agentTimedOut"
      | "verifierTimedOut"
      | "failureSummary"
      | "log"
      | "artifacts"
      | "tokenUsage"
      | "apiCostUsd"
      | "costSource"
      | "cacheWritesInferred"
      | "billedCostUsd"
      | "subagentCalls"
    >
  >;

/**
 * One trial's error, why it failed its tests, model cost, final response, solver transcript,
 * Harbor output and artifacts. The app's trial dialog and selfbench.dev's trace viewer both show
 * trials with it.
 */
export function TrialDetails({
  trial,
  active = false,
  agentMinutes,
  artifactUrl,
}: {
  trial: TrialTranscript;
  /** The trial's run is still queued or running, so its transcript may be partial. */
  active?: boolean;
  /** The agent's time limit, when the trial or its run recorded one. */
  agentMinutes?: number;
  /** Where an artifact downloads from; without it, artifacts are not listed. */
  artifactUrl?: (name: string) => string;
}) {
  const artifacts = artifactUrl ? (trial.artifacts ?? []) : [];
  const documents = artifactUrl && !active ? capturedDocuments(trial.steps) : [];
  const finalMessage = trial.steps
    .filter((step) => (step.role === "agent" || step.role === "assistant") && step.text)
    .at(-1)?.text;
  return (
    <div className="[&_h4]:mb-3 [&_h4]:text-sm [&_h4]:font-semibold [&_h5]:my-2 [&_h5]:text-xs [&_h5]:text-muted-foreground [&_details]:mt-3 [&_details]:border [&_details]:border-border [&_details]:bg-background [&_summary]:cursor-pointer [&_summary]:px-4 [&_summary]:py-3 [&_summary]:text-sm [&_summary]:font-medium [&_details_h5]:px-4 [&_pre]:max-h-96 [&_pre]:overflow-auto [&_pre]:bg-muted/60 [&_pre]:p-4 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-6 [&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere">
      {trial.error && <p className="mb-4 text-sm text-destructive">{trial.error}</p>}
      {trial.agentTimedOut && (
        <p className="mb-4 text-sm text-muted-foreground">
          The agent reached its {agentMinutes ?? AGENT_MINUTES}-minute limit, so it was scored on
          the work it had done by then.
        </p>
      )}
      {trial.verifierTimedOut && (
        <p className="mb-4 text-sm text-muted-foreground">
          The tests ran past the task's time limit, so the trial failed.
        </p>
      )}
      {trial.failureSummary && (
        <div className="mb-5 border-l-2 border-foreground/30 bg-muted/60 p-4">
          <h4>Why It Failed</h4>
          <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
            {trial.failureSummary.text}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            Summarized by{" "}
            {findModel(trial.failureSummary.model)?.label ?? trial.failureSummary.model} from the
            test output and the solver’s changes.
          </p>
        </div>
      )}
      {documents.map(([path, content]) => (
        <section key={path} className="mb-5 border border-border bg-muted/60 p-4">
          <h4>Written Output: {path}</h4>
          <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">{content}</p>
        </section>
      ))}
      <TokenCosts trial={trial} />
      {!active && finalMessage && (
        <div className="my-5 border-l-2 border-foreground/30 bg-muted/60 p-4 [&_p]:text-sm [&_p]:leading-relaxed [&_p]:whitespace-pre-wrap [&_p]:wrap-anywhere">
          <h4>Solver’s Final Response</h4>
          <p>{finalMessage}</p>
        </div>
      )}
      <h4>Solver Transcript</h4>
      {!trial.steps.length && (
        <p className="mt-2 text-sm text-muted-foreground">
          {active
            ? "Waiting for transcript events. Available raw solver and tool output is shown below."
            : trial.log === undefined
              ? "This harness did not produce a readable structured transcript."
              : "This harness did not produce a readable structured transcript. Inspect the raw output and artifacts below."}
        </p>
      )}
      <ol className="m-0 list-none p-0 [&>li]:border-t [&>li]:border-border [&>li]:py-4 [&_p]:text-sm [&_p]:leading-relaxed [&_p]:whitespace-pre-wrap [&_p]:wrap-anywhere">
        {trial.steps.map((step, stepIndex) => (
          <li key={step.id}>
            <span className="mb-2.5 block text-xs font-semibold text-muted-foreground">
              {stepIndex + 1} · {roleLabel(step.role)}
            </span>
            {step.text && <p>{step.text}</p>}
            {step.tools.map((tool) => (
              <details key={tool.id}>
                <summary>{tool.name}</summary>
                <h5>Input</h5>
                <pre>{tool.input}</pre>
                <h5>Output</h5>
                <pre>{tool.output || "No output captured yet"}</pre>
              </details>
            ))}
          </li>
        ))}
      </ol>
      {trial.log !== undefined && (
        <details open={!trial.steps.length}>
          <summary>Harbor Output</summary>
          {/* Unwrapped so Harbor's result tables keep their columns; the panel scrolls sideways. */}
          <pre className="whitespace-pre!">{trial.log || "No output yet."}</pre>
        </details>
      )}
      {artifactUrl && artifacts.length > 0 && (
        <details className="[&_p]:mt-3 [&_p]:text-sm [&_p]:text-muted-foreground [&_ul]:list-none [&_ul]:p-0 [&_a]:block [&_a]:py-2 [&_a]:font-mono [&_a]:text-sm [&_a]:text-foreground [&_a]:underline [&_a]:decoration-foreground/25 [&_a]:underline-offset-4 [&_a]:wrap-anywhere [&_a:hover]:decoration-foreground">
          <summary>Artifacts · {artifacts.length}</summary>
          <p>Sanitized text exports; large files may be capped at 1 MiB.</p>
          <ul>
            {artifacts.map((name) => (
              <li key={name}>
                <a href={artifactUrl(name)}>{name.split("/").slice(2).join("/")}</a>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
