import { like } from "drizzle-orm";
import type { ReviewBatch, ReviewBatchProgress } from "../../code-review/batch.js";
import type { Database } from "../../db/client.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import { evaluationRecords } from "../../db/schema.js";

const prefix = (orgId: number, repoId: number) =>
  `organizations/${orgId}/review-batches/${repoId}/`;

/** The IDs of every batch a repository has had. */
export async function reviewBatchIds(db: Database, orgId: number, repoId: number) {
  const root = prefix(orgId, repoId);
  const rows = await db
    .select({ path: evaluationRecords.path })
    .from(evaluationRecords)
    .where(like(evaluationRecords.path, `${root}%`));
  return rows.map(({ path }) => path.slice(root.length));
}

/**
 * A repository's batch records, kept after each batch ends. The API creates one when a batch is
 * accepted; from then on its workflow alone reports progress into it.
 */
export function reviewBatches(records: EncryptedRecordStore, orgId: number, repoId: number) {
  const path = (id: string) => prefix(orgId, repoId) + id;
  return {
    create: (batch: ReviewBatch) => records.write(path(batch.id), batch, 0),
    read: async (id: string) => (await records.read<ReviewBatch>(path(id)))?.value,
    destroy: (id: string) => records.destroy(path(id)),
    async report(id: string, progress: ReviewBatchProgress) {
      const row = await records.read<ReviewBatch>(path(id));
      if (row) await records.write(path(id), { ...row.value, ...progress }, row.version);
    },
  };
}
