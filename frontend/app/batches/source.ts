import type { ReactNode } from "react";
import type { TaskRef } from "../task/review-queue";
import type { BatchStatus } from "./batch-api";

type BatchPhase = BatchStatus["phase"];

/** One count on the batch page's progress panel: its label, its value, and the color a nonzero value takes. */
export type BatchMetric = readonly [label: string, count: number | undefined, color: string];

/** One row of a batch's task list. */
export interface BatchTaskRow {
  key: string;
  title: string;
  /** Identifiers are set in mono; titles a person wrote are not. */
  mono?: boolean;
  note?: string;
  error?: string;
  /** Where the row opens, and its place in the queue the task page moves through. */
  to?: string;
  task?: TaskRef;
  difficulty?: string;
  stage?: string;
  /** How the task stands. Rows are filtered by it. */
  result: string;
  tone?: "running" | "success" | "failure";
}

/** A batch as the shared pages draw it. */
export interface BatchView {
  /** Undefined until the batch's status has loaded. */
  phase?: BatchPhase;
  phaseLabel?: string;
  /** History's progress column and the Dataset's live strip, such as `12 Discovered`. */
  summary: string[];
  /** History's line under the batch's name, after its date. */
  detail: string;
  /** The batch page's line under its name, after its date. */
  description?: ReactNode;
  actions?: ReactNode;
  notices?: ReactNode;
  progress?: { metrics: readonly BatchMetric[]; discovered: string };
  /** What comes between progress and tasks: how the batch found its candidates. */
  sections?: ReactNode;
  tasks?: {
    rows: BatchTaskRow[];
    /** Shown when there are no rows; `pending` while some are still on the way. */
    empty: { title: string; body: string; pending?: boolean };
  };
}

export interface BatchEntry<Status> {
  id: string;
  /** ISO time. */
  startedAt: string;
  startedBy?: string;
  /** Set when listing the batches already says how each stands. */
  status?: Status;
}

/**
 * Where a benchmark's batches come from and how each is shown. Code Generation, Code Review and
 * Documentation Review each give one to `BatchProvider`; History, the batch page and the Dataset's
 * live strip are the same components for all three.
 */
export interface BatchSource<Status = unknown> {
  /** Changes only when a different benchmark's batches are meant. */
  key: string;
  /** What page titles name the benchmark by. */
  label: string;
  dataset: string;
  history: string;
  batch(id: string): string;
  emptyHistory: string;
  list(): Promise<BatchEntry<Status>[]>;
  status(id: string): Promise<Status>;
  /** Whether the batch may still change, so it is read again soon. */
  active(status: Status): boolean;
  view(entry: BatchEntry<Status>, status: Status | undefined, refresh: () => void): BatchView;
}

/** Hides a source's status type from the pages, which only ever hand it back. */
export const batchSource = <Status>(source: BatchSource<Status>) => source as BatchSource;
