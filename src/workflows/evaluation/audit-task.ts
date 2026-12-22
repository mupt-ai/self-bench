import type { TaskAuditRequest } from "../../evaluation/summaries/task-audit.js";
import { askedEvaluationActivities } from "./proxies.js";

/**
 * Audits whether a task is fair from its failed attempts (task-audit.ts), on the app's request.
 *
 * @public
 */
export async function selfBenchTaskAuditWorkflow(request: TaskAuditRequest): Promise<void> {
  await askedEvaluationActivities.auditSolverTask(request);
}
