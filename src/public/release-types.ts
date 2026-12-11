import type { ThinkingLevel } from "../contracts/models.js";
import type { CredentialInfo } from "../db/credentials.js";
import type { TaskRecord } from "../db/tasks.js";
import type { Harness } from "../evaluation/models.js";
import type { EvaluationInput, EvaluationTrial } from "../evaluation/types.js";

/**
 * What selfbench.dev reads, as the server writes it: the one definition of the public shapes,
 * which the site's `contract.ts` names for its pages. Aggregates, plus each task's files when
 * the publisher chose to publish them, and each setting's result and transcript on each task
 * when they chose that too; never credentials, endpoint hosts, Harbor logs beyond the verifier's
 * test output, or people.
 */
export const RELEASE_SCHEMA_VERSION = 1;

/** The provider a run's model credential routes through. */
type ReleaseProvider = NonNullable<EvaluationInput["credentials"]>["provider"];
/** API key or ChatGPT sign-in: the model credential's sign-in type. */
export type ReleaseSignIn = CredentialInfo["auth"];

/** A repository as GitHub identifies it. The id is the stable key across renames. */
export interface ReleaseRepository {
  id: number;
  fullName: string;
  /** Card metadata, as GitHub reported it when the release was written. */
  description?: string;
  language?: string;
  defaultBranch?: string;
  stars?: number;
  pushedAt?: string;
  ownerAvatarUrl?: string;
}

/** The workspace that ran and released the evals. Never the person who pressed Release. */
export interface ReleasePublisher {
  login: string;
  kind: "org" | "user";
  avatarUrl?: string;
}

/** One model configuration, scored over every task in the release. */
export interface ReleaseSetting {
  /**
   * Unique within a release: model, harness, and reasoning level. Safe as a React key or URL fragment.
   */
  id: string;
  model: { catalogId: string; name: string; label: string };
  harness: Harness;
  reasoningLevel: ThinkingLevel;
  /** Model vendor (or custom), not the route used for any one task. */
  provider: ReleaseProvider;
  /** Legacy releases had a single sign-in type. Combined releases omit this field. */
  signIn?: ReleaseSignIn;
  /** True for a custom model; endpoint hosts are not public. */
  custom: boolean;
  /**
   * The saved harness (run condition) its trials ran under, by the name its publisher gave it;
   * absent for the harness as it ships.
   */
  customHarness?: string;
  /**
   * The repo ablation this setting ran in: its tasks were changed by that environment, so its
   * results are not the released tasks as they are. Absent for the tasks as they are.
   */
  ablation?: string;
  tasks: number;
  passed: number;
  /** Cohort tasks this setting attempted (any status); omitted on legacy releases. */
  attempted?: number;
  /** Cohort tasks with an eligible graded trial; equals `tasks` when fully covered. */
  graded?: number;
  /** Cohort tasks with no eligible trial whose latest attempt errored or failed verification. */
  errors?: number;
  /** Cohort tasks that completed and graded but lacked a valid cost. */
  unpriced?: number;
  /** Fixed-cohort pass percentage, 0 to 100 (`passed / tasks * 100`). */
  accuracy: number;
  /** Mean over the tasks with a price; a task without one is not counted as free. */
  costPerTaskUsd: number;
  totalCostUsd: number;
  /** Zero means no cost evidence; an aggregate zero is not a free setting. */
  costedTasks?: number;
  /** Mean wall-clock minutes per task, over the tasks whose trial was timed; absent when none was. */
  minutesPerTask?: number;
  onFrontier: boolean;
}

/** What a release row stores in `payload`: everything public except the row's id and time. */
export interface ReleasePayload {
  schemaVersion: typeof RELEASE_SCHEMA_VERSION;
  repository: ReleaseRepository;
  publisher: ReleasePublisher;
  /** Number of tasks in the release's scored cohort. */
  tasks: number;
  /**
   * How the cohort was chosen: `"fixed"` pins every setting to an explicit approved task cohort
   * (partial settings keep their denominator at `tasks`); `"intersection"` (exploratory) limits
   * the cohort to tasks all selected settings covered. Absent on legacy releases.
   */
  cohortMode?: "fixed" | "intersection";
  settings: ReleaseSetting[];
  /** Setting ids on the accuracy-versus-cost Pareto frontier. */
  frontier: string[];
  /** Set when the publisher chose to publish the tasks, for anyone to browse and download. */
  tasksPublished?: true;
  /**
   * Set when the publisher also chose to publish each setting's result on each task, with its
   * transcript. Only ever set with `tasksPublished`, since the results name the tasks.
   */
  trialsPublished?: true;
  /** Set when the publisher chose to publish the latest Model Summaries report for its settings. */
  modelSummaries?: ReleaseModelSummaries;
  /**
   * Set on a public benchmark's release (a Harbor registry dataset, such as Terminal-Bench), whose
   * `repository` is then the benchmark: its registry name, and the version its tasks were frozen at.
   */
  benchmark?: { ref: string };
}

/**
 * What one model wrote of a release's settings (Model Summaries in the app), frozen when it was
 * released. It describes tendencies, never individual tasks.
 */
export interface ReleaseModelSummaries {
  /**
   * The failure modes the settings share. Only when the report compared no setting left out of
   * the release, since it names the settings it compared.
   */
  overview?: string;
  /** Each covered setting's own section, by setting id. */
  settings: Record<string, string>;
  /** The catalog id, or a custom endpoint's model id, of the model that wrote it. */
  model: string;
  summarizedAt: string;
}

/** One release of one repository by one publisher, as served: the payload plus id and time. */
export interface PublishedRelease extends ReleasePayload {
  releaseId: string;
  releasedAt: string;
}

/** What a release may publish beyond its scores: its tasks, their trials, its model summaries. */
export type ReleasePublished = Pick<
  ReleasePayload,
  "tasksPublished" | "trialsPublished" | "modelSummaries"
>;

/**
 * What a results page's summaries, results by task, and tasks read of its release: a
 * repository's or public benchmark's (`PublishedRelease`), or a group's, which has no repository.
 */
export type PublishedResults = ReleasePublished &
  Pick<PublishedRelease, "releaseId" | "settings" | "tasks" | "benchmark"> & {
    repository?: Pick<ReleaseRepository, "fullName">;
  };

/** One task of a release that published its tasks, as selfbench.dev lists it. */
export interface PublishedTask {
  /** The task's id, unique within the release and safe in an address (numbered if two match). */
  id: string;
  /** Absent for a public benchmark's task, which has none. */
  difficulty?: TaskRecord["difficulty"];
  /** On a group's release, the member repository (`owner/name`) the task is from. */
  repository?: string;
  /** The merged pull request the task was built from. */
  sourcePr?: number;
  sourceUrl?: string;
  /**
   * Whether each setting passed it, by setting id; only on a release that published its trials.
   * Every setting of a release has a result on every one of its tasks.
   */
  passed?: Record<string, boolean>;
  /**
   * Minutes each setting's attempt took, by setting id, for the attempts that were timed; only
   * alongside `passed`.
   */
  minutes?: Record<string, number>;
}

/**
 * One setting's trial on one published task: its result, how the verifier graded it and why it
 * failed, what it cost, and the solver's transcript, with secrets redacted. Of Harbor's log only
 * the verifier's test output; never the rest of it, the artifacts, or the error, which can name
 * endpoint hosts and sandbox details.
 */
export interface PublishedTrial
  extends Pick<
    EvaluationTrial,
    | "startedAt"
    | "finishedAt"
    | "agentStartedAt"
    | "agentFinishedAt"
    | "agentTimedOut"
    | "verifierTimedOut"
    | "failureSummary"
    | "apiCostUsd"
    | "costSource"
    | "tokenUsage"
    | "cacheWritesInferred"
    | "steps"
    | "rewards"
  > {
  taskId: string;
  settingId: string;
  passed: boolean;
  /** The agent's time limit on the run, in minutes. */
  agentMinutes?: number;
  /** What the verifier's tests printed (the task's tests/test.sh), when the trial kept it. */
  verifierOutput?: string;
}

/** A published task's files: small text files with their contents, the rest by size alone. */
export interface PublishedTaskFiles {
  taskId: string;
  files: readonly { path: string; sizeBytes: number; text?: string }[];
}

/** One release line's current release, as the public API lists it. */
export interface PublishedLine {
  release: PublishedRelease;
  /** Always false until maintainers can endorse a line. */
  endorsed: boolean;
}
