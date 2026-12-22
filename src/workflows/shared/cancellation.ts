import { CancellationScope, isCancellation } from "@temporalio/workflow";

/** True when the current workflow cancellation scope has been cancelled. */
export function isWorkflowCancelled(): boolean {
  return CancellationScope.current().consideredCancelled;
}

/** Runs cleanup or settlement work that must finish even while a cancellation is pending. */
export function nonCancellable<T>(fn: () => Promise<T>): Promise<T> {
  return CancellationScope.nonCancellable(fn);
}

/** Re-throws Temporal cancellation failures so callers never swallow workflow cancellation. */
export function rethrowCancellation(error: unknown): void {
  if (isCancellation(error)) throw error;
}

/** The innermost cause's message: Temporal wraps activity failures several levels deep. */
export function rootMessage(error: unknown): string {
  let current = error;
  while (current instanceof Error && current.cause instanceof Error) current = current.cause;
  return current instanceof Error ? current.message : String(current);
}
