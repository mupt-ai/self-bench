import type { AgentContract } from "./agent-contract.js";
import type { SubagentThinking } from "./conditions.js";
import type { EvaluationBlocked } from "./evaluation-guard.js";
import type { EvaluationScope } from "./evaluation-scope.js";
import type { HarnessOptions } from "./harness-options.js";
import type { Harness } from "./harnesses.js";
import type { ImportedOutput } from "./imported-output.js";
import type { CatalogProvider, ModelPricing, ThinkingLevel } from "./models.js";
import type { ResourceRequest } from "./resources.js";
import type { TrialRubric } from "./scoring.js";
import type { TaskImages } from "./task.js";
import type { TaskLimitEdits } from "./task-limits.js";
import type { TrialActivity } from "./trial-activity.js";

/**
 * Every auth a credential row or a past run may record: also the provider sign-ins (Codex's
 * ChatGPT, Claude Code's Claude, Muse Code's Meta) SelfBench took before, and
 * retired Dari Link connections (`dari-link`), which results and cost accounting still read.
 * Private SDK runs also use the Codex and Claude auth labels.
 */
export const credentialAuths = [
  "api-key",
  "dari-link",
  "codex-login",
  "claude-login",
  "muse-login",
] as const;

type CredentialAuth = (typeof credentialAuths)[number];

/**
 * What a task's LLM judge (or simulated user) reads: every judge variable, which a judge credential
 * fills, and those with no default, which it must.
 */
export interface JudgeNeeds {
  variables: string[];
  required: string[];
}

/**
 * A run condition: what a batch changes for every task it picks (skills, extra instructions,
 * built-in harness options, a declarative BYO-agent contract, a repository environment, or a
 * subagent model). Results keep each condition apart from the baseline for side-by-side comparison.
 */
export interface RunCondition {
  /** A digest of what it changes: two conditions that change the same things are one. */
  readonly id: string;
  readonly name: string;
  /** GitHub sources, each `https://github.com/org/repo[/tree/ref]`, whose `skills/` Harbor installs. */
  readonly skills: readonly string[];
  readonly instructions?: string;
  /** The repository environment its tasks ran in, by id and name. */
  readonly environment?: { readonly id: number; readonly name: string };
  /** The one harness it changes, when it changes one: its options, skills, and subagents. */
  readonly harness?: Harness;
  /** Declarative BYO-agent contract, frozen with its pinned SHA-256 digest when the batch starts. */
  readonly contract?: AgentContract;
  /** That harness's Harbor agent options; a condition with any runs only on that harness. */
  readonly harnessOptions?: HarnessOptions;
  /**
   * The model its subagents run on, by catalog id, and what the harness is told about delegating
   * (empty for nothing), with the thinking level it picked for them, when it picked one. A
   * condition with one runs only on the harnesses that take one, and its runs record the model
   * as served (EvaluationInput.subagent).
   */
  readonly subagent?: {
    readonly catalogId: string;
    readonly prompt: string;
    readonly thinking?: SubagentThinking;
  };
}

type EvaluationSandbox = "docker" | "modal" | "e2b" | "daytona" | "vercel";

export interface EvaluationTask {
  runId: string;
  taskId: string;
  bundleKey: string;
  /** The images the task's checks ran on; every trial starts from them. */
  images?: TaskImages;
  /**
   * A task frozen from Harbor's registry (freezeRegistryTasks), as `org/name@sha256:…`; its
   * bundle holds the task exactly as published, which trials run unchanged, with its own limits.
   */
  registry?: string;
  /** For a registry task, the most minutes a trial of it takes by its own limits. */
  minutes?: number;
  /** For a registry task with an LLM judge, the judge variables its judge credential fills. */
  judge?: JudgeNeeds;
  /** For a registry task whose sandbox is a Compose project, which only Docker runs. */
  compose?: true;
  /** What its task.toml asks of a sandbox, checked against the sandbox credential's limits. */
  resources?: ResourceRequest;
  /** For a task SelfBench built, its limits as edited when the run started, or was re-graded. */
  limits?: TaskLimitEdits;
  /** Set by a re-grade against the current version: trials grade on this entry, then join it. */
  replaces?: string;
}

/**
 * The model a run's subagents use in place of its own (subagents.ts): Claude Code's and Codex's
 * delegated agents call it through the gateway, on its own credential.
 */
export interface SubagentModel {
  /** The catalog's id for it, which names it in a setting whatever credential serves it. */
  catalogId: string;
  /** The gateway's id for it, `provider/model`. */
  model: string;
  label: string;
  credentialId: string;
  /**
   * The level the gateway serves every subagent call at, whatever level the harness asks its
   * subagents' model for: the one its condition picked (RunCondition.subagent), or else the one a
   * row of this model runs at when none is chosen (defaultThinking). Absent, the model's own
   * default.
   */
  thinking?: ThinkingLevel;
  /**
   * What the harness is told about delegating, as the run's condition gave it; empty for nothing.
   * Runs that named their subagent model on a model row have none, and are told
   * DEFAULT_SUBAGENT_PROMPT (harbor_gateway.py).
   */
  prompt?: string;
}

interface DariRouter {
  readonly id: string;
  readonly name: string;
}

export interface EvaluationInput extends EvaluationScope {
  id: string;
  tenant: string;
  startedBy: string;
  createdAt: string;
  model: string;
  modelName: string;
  /**
   * The model's name for people, when its route doesn't say it: a Dari connection's name for a
   * model it serves (`GPT-6.1 Terra` for `dari-link/openai/gpt-6.1-terra`). Otherwise the run is
   * labelled by its model name.
   */
  modelLabel?: string;
  thinking?: ThinkingLevel;
  /** The run condition its trials ran under (conditions.ts); none for the tasks as they are. */
  condition?: RunCondition;
  /** The model the harness's subagents run on instead of the run's own (subagents.ts). */
  subagent?: SubagentModel;
  /**
   * The Dari router a Dari run's credential names (`rtr_…`), and that credential's name when the
   * run started: a setting of its own, apart from the default router and every other router.
   */
  router?: DariRouter;
  harnesses: Harness[];
  sandbox: EvaluationSandbox;
  tasks: EvaluationTask[];
  /** The longest agent and test minutes of its tasks (runMinutes), which bound each trial. */
  agentMinutes?: number;
  testMinutes?: number;
  /** Runs from before tasks had `limits`: the sites every task's tests could reach. */
  gradingHosts?: string[];
  /** For registry tasks: the longest of their own limits, which bounds trials instead. */
  taskMinutes?: number;
  /** Max concurrent trials, split from the credentials' `maxSandboxes` limits at start. */
  maxTrials?: number;
  /** Optional hard USD spend cap per trial enforced by the model gateway. */
  maxTrialCostUsd?: number;
  /** Optional hard USD spend cap across the entire run enforced by the model gateway. */
  maxRunCostUsd?: number;
  /** Requests close to the sandbox credential's limits, or that its provider rounds. */
  resourceWarnings?: string[];
  pricing?: ModelPricing;
  /**
   * Failed trials are explained (failure-summary.ts), which sends their material to the summary
   * model through SelfBench's account: set for a public repository, a benchmark (a public Harbor
   * registry dataset), or one already running on managed model access.
   */
  explainFailures?: boolean;
  credentialOwnerId?: number;
  credentialOrgId?: number;
  batchId?: string;
  credentials?: {
    modelCredentialId: string;
    /** Bound to the authenticated member by the batch API, never read from the draft. */
    subscriptionUserId?: number;
    sandboxCredentialId: string;
    provider: CatalogProvider;
    auth?: CredentialAuth;
    /** A benchmark's LLM judge: the credential its tasks' judge variables come from; with `judgeSubscriptionUserId`, its owner's private Codex plan. */
    judgeCredentialId?: string;
    judgeSubscriptionUserId?: number;
  };
}

export interface SolverStep {
  id: string;
  role: string;
  text: string;
  tools: { id: string; name: string; input: string; output: string }[];
}

/** One trial to explain (failure-summary.ts): its evaluation, its place there, and its task. */
export interface FailedTrial extends EvaluationScope {
  id: string;
  index: number;
  /** The task's bundle, to rebuild the trial's material from when it kept none. */
  bundleKey?: string;
  /** Explicit on-demand BYOK selection. Only references, never secrets, enter workflow history. */
  explanation?: { orgId: number; credentialId: string; model: string };
}

/** A model's explanation of a failed trial, and the catalog id of the model that wrote it. */
export interface FailureSummary {
  text: string;
  model: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface EvaluationTrial {
  taskId: string;
  runId: string;
  harness: Harness;
  status: "queued" | "running" | "completed" | "failed";
  rewards: Record<string, number>;
  error?: string;
  log: string;
  steps: SolverStep[];
  artifacts: string[];
  startedAt?: string;
  /** When Harbor's agent started and finished, from its result: the agent's own time. */
  agentStartedAt?: string;
  agentFinishedAt?: string;
  /** The attempt holding a running trial; another attempt may take it over until the solver starts. */
  claim?: string;
  /** When Harbor started; from then on the trial may have spent, so it never runs again. */
  solverStartedAt?: string;
  activity?: TrialActivity;
  finishedAt?: string;
  /** The agent was stopped at its time limit, `agentMinutes`; it is scored on what it left. */
  agentTimedOut?: boolean;
  agentMinutes?: number;
  /** The task's tests ran past their time limit: the trial fails (reward 0) rather than erroring, as the agent's own. */
  verifierTimedOut?: boolean;
  /**
   * A provider's cyber classifier blocked the agent's request (cyberBlocked in output.ts). Such a
   * trial completes with reward 0, as a failure, and is counted apart from the other failures.
   */
  cyberBlocked?: boolean;
  /** ArtifactStore key of persisted solver outputs (result.json + artifacts/**) for grading/re-grading. */
  solverArchiveKey?: string;
  /** Set when `solverArchiveKey` holds imported files, not what the agent left. */
  importedOutput?: ImportedOutput;
  /** When grading or re-grading last completed. */
  gradedAt?: string;
  /** Structured scalar/rubric grading breakdown alongside Harbor's numeric rewards. */
  rubric?: TrialRubric;
  /** Why a completed trial failed its tests, in plain language (failure-summary.ts). */
  failureSummary?: FailureSummary;
  modelVerified?: boolean;
  apiCostUsd?: number;
  tokenUsage?: TokenUsage;
  cacheWritesInferred?: boolean;
  /** Cost source: gateway billing, list reference rates, Harbor estimate, or router reference rates. */
  costSource?: "harbor" | "reference-rates" | "gateway" | "router-reference-rates";
  /** What the gateway charged, for comparing with the bill; apiCostUsd is the cost shown. */
  billedCostUsd?: number;
  /** Subagent call count when running with a subagent model. */
  subagentCalls?: number;
}

export interface EvaluationRun extends Omit<EvaluationInput, "tasks"> {
  revision: number;
  datasetKey?: string;
  modelLabel: string;
  status: "queued" | "running" | "completed" | "failed";
  trials: EvaluationTrial[];
  finishedAt?: string;
  error?: string;
  /** Set while the evaluation workflow has paused scheduling new trials due to an outage or probe block. */
  blocked?: EvaluationBlocked;
  /** When deleted (`deleteEvaluation`), omitted from lists but kept for published releases. */
  deletedAt?: string;
  /** In a repository group's lists, the member's `owner/name` that owns this run. */
  sourceRepository?: string;
  deletedBy?: string;
}

export function evaluationTaskKey(runId: string, taskId: string): string {
  return JSON.stringify([runId, taskId]);
}

export const hostedSandboxes = ["e2b", "modal", "daytona", "vercel"] as const;
/** What a batch may run on: a cloud provider, or the worker's own Docker where it is allowed. */
export type EvaluationSandboxChoice = "docker" | (typeof hostedSandboxes)[number];
