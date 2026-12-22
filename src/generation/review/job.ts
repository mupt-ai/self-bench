import type { Vault } from "../../db/vault.js";
import type { DatasetJob, DatasetKey, PullRecord } from "./types.js";

/** Long enough for a person to review the candidates; after this the run's records are gone. */
export const DATASET_TTL_MS = 14 * 24 * 3600 * 1000;

/**
 * A run's private records in the owner's member vault: one job record (scope and freeze state) and
 * one record per PR. Each PR's child is the only writer of its record, so parallel PRs never
 * contend for a version.
 */
export function datasetJob(vault: Vault, key: DatasetKey) {
  const use = vault.memberRecords;
  if (!use) throw new Error("Review dataset generation requires member records");
  const root = `review-datasets/${key.repoId}/${key.id}`;
  const pullPath = (pull: number) => `${root}/pulls/${pull}`;
  return {
    create: (job: DatasetJob) => use(key, (r) => r.write(root, job, 0)),
    async read() {
      const row = await use(key, (r) => r.read<DatasetJob>(root));
      if (!row || row.value.expires < Date.now()) throw new Error("Expired review dataset");
      return row;
    },
    async writeJob(job: DatasetJob, version: number) {
      await use(key, (r) => r.write(root, job, version));
    },
    /** Applies `change` to one PR's record and saves it; sequential per PR by construction. */
    async updatePull(pull: number, change: (record: PullRecord) => PullRecord) {
      await use(key, async (r) => {
        const row = await r.read<PullRecord>(pullPath(pull));
        await r.write(pullPath(pull), change(row?.value ?? {}), row?.version ?? 0);
      });
    },
    async readPulls(pulls: readonly number[]) {
      return use(key, async (r) => {
        const rows = await Promise.all(pulls.map((pull) => r.read<PullRecord>(pullPath(pull))));
        return rows.map((row) => row?.value ?? {});
      });
    },
    /** Removes the run's job record and the given PRs' records. Idempotent. */
    async destroy(pulls: readonly number[]) {
      await use(key, async (r) => {
        await Promise.all([r.destroy(root), ...pulls.map((pull) => r.destroy(pullPath(pull)))]);
      });
    },
  };
}
