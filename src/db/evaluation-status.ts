import { and, eq, inArray } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import { ensureLegacyImported } from "./evaluation-legacy.js";
import { evaluations } from "./evaluation-schema.js";
import { scopeMatch } from "./evaluation-tx.js";

/** Missing runs may still start. Legacy rows must be reconciled before trusting their status. */
export async function hasUnfinishedEvaluations(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  ids: string[],
): Promise<boolean> {
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const chunk = ids.slice(offset, offset + 1000);
    const state = {
      id: evaluations.id,
      status: evaluations.status,
      hydrated: evaluations.hydrated,
    };
    const rows = await db
      .select(state)
      .from(evaluations)
      .where(and(scopeMatch(scope), inArray(evaluations.id, chunk)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of chunk) {
      let row = byId.get(id);
      if (!row?.hydrated) {
        await ensureLegacyImported(db, artifacts, scope, id);
        [row] = await db
          .select(state)
          .from(evaluations)
          .where(and(scopeMatch(scope), eq(evaluations.id, id)));
      }
      if (!row || row.status === "queued" || row.status === "running") return true;
    }
  }
  return false;
}
