import { MAX_CANDIDATES_PER_RUN } from "../../../../src/contracts/config/execution-limits";
import type { BatchStatus } from "../../../../src/generation/batches/progress";
import type { GenerationSettings } from "../../../../src/generation/settings/settings";
import { checkSessionExpired } from "../../session-expired";

export type { BatchStatus };
export interface BatchRepoId {
  org: string;
  fullName: string;
}
export interface CandidateCounts {
  easy: number;
  medium: number;
  hard: number;
}
/** What each task is built from: one merged PR, or a feature built over several. */
export type BatchUnit = "pull_request" | "feature";
export interface BatchRun {
  runId: string;
  attachedAt: string;
  attachedBy: string;
}
export class BatchRequestError extends Error {
  constructor(
    message: string,
    readonly runId?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BatchRequestError";
  }
}
const root = ({ org, fullName }: BatchRepoId) =>
  `/api/orgs/${encodeURIComponent(org)}/repos/${fullName.split("/").map(encodeURIComponent).join("/")}/batches`;
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "content-type": "application/json" } });
  checkSessionExpired(response);
  const body = await response.json();
  if (!response.ok)
    throw new BatchRequestError(
      String(body.error ?? response.status),
      typeof body.runId === "string" ? body.runId : undefined,
      response.status,
    );
  return body as T;
}
export const listBatches = (repo: BatchRepoId) => request<{ batches: BatchRun[] }>(root(repo));
export const startBatch = (
  repo: BatchRepoId,
  candidateCounts: CandidateCounts,
  generation: GenerationSettings,
  focus = "",
  unit: BatchUnit = "pull_request",
) =>
  request<{ runId: string }>(root(repo), {
    method: "POST",
    body: JSON.stringify({
      candidateCounts,
      ...(focus.trim() ? { focus: focus.trim() } : {}),
      ...(unit === "feature" ? { unit } : {}),
      generation,
    }),
  });
export const fetchBatch = (repo: BatchRepoId, runId: string) =>
  request<BatchStatus>(`${root(repo)}/${runId}`);
export const cancelBatch = (repo: BatchRepoId, runId: string) =>
  request(`${root(repo)}/${runId}/cancel`, { method: "POST" });
export const batchIsTerminal = (phase: string) =>
  ["complete", "failed", "blocked", "cancelled"].includes(phase);
export function validCandidateCounts(counts: CandidateCounts): boolean {
  const values = Object.values(counts);
  const total = values.reduce((sum, n) => sum + n, 0);
  return (
    values.every((n) => Number.isInteger(n) && n >= 0) &&
    total > 0 &&
    total <= MAX_CANDIDATES_PER_RUN
  );
}
