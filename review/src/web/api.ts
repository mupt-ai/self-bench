import type { GenerationCost } from "../../../src/contracts/index";
import type { RepoList } from "../../../src/contracts/repo-lists";
import { checkSessionExpired } from "../session-expired";

export interface Repo {
  githubId: number;
  fullName: string;
  name: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  language?: string;
  description?: string;
  pushedAt?: string;
}

export interface RepoDetail {
  repo: Repo;
  mergedPullRequests: number;
  since: string;
}

/**
 * A repository connected to the org, or an eval (kind "eval", named `evals/<slug>`): the org's own
 * collection of workspace scenarios. Tasks accumulate under either.
 */
export interface ConnectedRepo {
  kind: "github" | "eval";
  fullName: string;
  defaultBranch: string;
  private: boolean;
  continuous: boolean;
  /** Whether it is on PR Benchmarks, and on Docs Checks: separate lists (contracts/repo-lists). */
  prBenchmark: boolean;
  docsCheck: boolean;
  docsDataset?: string;
  connectedBy: string;
  connectedAt: string;
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { accept: "application/json", ...init?.headers },
  });
  checkSessionExpired(response);
  if (!response.ok) {
    let detail = String(response.status);
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      // keep the status code
    }
    throw new Error(detail);
  }
  return response.json() as Promise<T>;
}

export async function fetchGitHubRepos(org: string): Promise<Repo[]> {
  const body = await requestJson<{ repos: Repo[] }>(
    `/api/orgs/${encodeURIComponent(org)}/github-repos`,
  );
  return body.repos;
}

export function fetchGitHubRepoDetail(fullName: string): Promise<RepoDetail> {
  return requestJson<RepoDetail>(`/api/github-repos/${fullName}`);
}

const reposUrl = (org: string) => `/api/orgs/${encodeURIComponent(org)}/repos`;

export async function fetchConnectedRepos(org: string): Promise<ConnectedRepo[]> {
  return (await requestJson<{ repos: ConnectedRepo[] }>(reposUrl(org))).repos;
}

/** Adds a repository to one list, leaving the other as it was. */
export async function connectRepo(org: string, fullName: string, list: RepoList) {
  const body = await requestJson<{ repo: ConnectedRepo }>(reposUrl(org), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fullName, list }),
  });
  return body.repo;
}

/** Takes a repository off one list (its tasks go once neither holds it), or deletes an eval. */
export async function disconnectRepo(org: string, fullName: string, list?: RepoList) {
  const query = list ? `?${new URLSearchParams({ list })}` : "";
  await requestJson<{ ok: true }>(`${reposUrl(org)}/${fullName}${query}`, { method: "DELETE" });
}

/** "1 task", "2 tasks". */
export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** "3d ago" style, for last-push columns; falls back to the date when older than a month. */
export function formatAgo(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 31) return `${days}d ago`;
  return iso.slice(0, 10);
}

export type TaskState =
  | "needs_review"
  | "accepted"
  | "rejected"
  | "failed"
  | "cancelled"
  | "in_progress";

interface TaskReview {
  decision: "approve" | "reject";
  note: string;
  decidedBy: string;
  decidedAt: string;
}

export interface TaskItem {
  runId: string;
  taskId: string;
  candidateId: string;
  difficulty: string;
  stage: string;
  pipelineStatus: string;
  state: TaskState;
  reasonSummary?: string;
  reason?: string;
  sourcePr?: number;
  sourceUrl?: string;
  /** A scenario's or a feature's title; neither has a single PR. */
  title?: string;
  /** A feature's merged pull requests, in merge order. */
  sourcePrs?: readonly number[];
  review?: TaskReview;
  syncedAt: string;
  round?: number;
  workflowId?: string;
  startedBy?: string;
  startedAt?: string;
  cost?: GenerationCost;
  /** The task feedback revised into this one. */
  revisedFrom?: { runId: string; taskId: string };
  feedback?: string;
}

/** One task as its page shows it: the task, and the revisions feedback started from it. */
export interface TaskDetail {
  task: TaskItem;
  revisions: TaskItem[];
}

export function fetchGenerationOptions(org: string, fullName: string) {
  return requestJson<import("./generation/GenerationFields").GenerationOptions>(
    `${repoPath(org, fullName)}/generation-options`,
  );
}

export interface RepoTaskCounts {
  total: number;
  accepted: number;
  needsReview: number;
  rejected: number;
  lastPr?: number;
}

export async function fetchTaskCounts(org: string): Promise<Record<string, RepoTaskCounts>> {
  const body = await requestJson<{ counts: Record<string, RepoTaskCounts> }>(
    `/api/orgs/${encodeURIComponent(org)}/task-counts`,
  );
  return body.counts;
}

/** A repository's API root, with each part of its name encoded. */
export const repoPath = (org: string, fullName: string) =>
  `/api/orgs/${encodeURIComponent(org)}/repos/${fullName.split("/").map(encodeURIComponent).join("/")}`;

export async function fetchTasks(org: string, fullName: string): Promise<TaskItem[]> {
  return (await requestJson<{ tasks: TaskItem[] }>(`${repoPath(org, fullName)}/tasks`)).tasks;
}

export async function fetchTask(
  org: string,
  fullName: string,
  runId: string,
  taskId: string,
): Promise<TaskDetail> {
  const body = await requestJson<{ task: TaskItem; revisions?: TaskItem[] }>(
    `${repoPath(org, fullName)}/tasks/${encodeURIComponent(runId)}/${encodeURIComponent(taskId)}`,
  );
  return { task: body.task, revisions: body.revisions ?? [] };
}

/** Starts an agent that revises the task from the feedback; the revision is a new task. */
export async function sendTaskFeedback(
  org: string,
  fullName: string,
  task: { runId: string; taskId: string },
  feedback: string,
  generation?: import("../../../src/contracts/generation").GenerationSettings,
): Promise<TaskItem> {
  const body = await requestJson<{ task: TaskItem }>(
    `${repoPath(org, fullName)}/tasks/${encodeURIComponent(task.runId)}/${encodeURIComponent(task.taskId)}/feedback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ feedback, ...(generation ? { generation } : {}) }),
    },
  );
  return body.task;
}

export async function cancelTaskGeneration(
  org: string,
  fullName: string,
  runId: string,
  taskId: string,
): Promise<{ state: "requested" | "confirmed" | "finished" }> {
  return requestJson(
    `${repoPath(org, fullName)}/tasks/${encodeURIComponent(runId)}/${encodeURIComponent(taskId)}/cancel`,
    { method: "POST" },
  );
}

export async function deleteTask(
  org: string,
  fullName: string,
  runId: string,
  taskId: string,
): Promise<void> {
  await requestJson<{ ok: true }>(
    `${repoPath(org, fullName)}/tasks/${encodeURIComponent(runId)}/${encodeURIComponent(taskId)}`,
    { method: "DELETE" },
  );
}

export async function putReview(
  org: string,
  fullName: string,
  runId: string,
  taskId: string,
  verdict: { decision: "approve" | "reject"; note: string },
): Promise<TaskItem> {
  const body = await requestJson<{ task: TaskItem }>(
    `${repoPath(org, fullName)}/tasks/${runId}/${encodeURIComponent(taskId)}/review`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(verdict),
    },
  );
  return body.task;
}

export async function clearReview(
  org: string,
  fullName: string,
  runId: string,
  taskId: string,
): Promise<TaskItem> {
  const body = await requestJson<{ task: TaskItem }>(
    `${repoPath(org, fullName)}/tasks/${runId}/${encodeURIComponent(taskId)}/review`,
    { method: "DELETE" },
  );
  return body.task;
}

export function taskArtifactsPath(org: string, fullName: string, runId: string, taskId: string) {
  return `${repoPath(org, fullName)}/tasks/${runId}/${encodeURIComponent(taskId)}/artifacts`;
}

export interface MergedPullRequest {
  number: number;
  title: string;
  author: string;
  mergedAt: string;
}

export interface PullRequestPage {
  pullRequests: MergedPullRequest[];
  nextPage: number | null;
  incomplete: boolean;
}

export function fetchMergedPullRequests(org: string, fullName: string, page = 1) {
  return requestJson<PullRequestPage>(`${repoPath(org, fullName)}/pull-requests?page=${page}`);
}
