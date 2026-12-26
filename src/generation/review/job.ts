import type { Vault } from "../../db/vault.js";
import type { DatasetJob, DatasetKey, PullRecord } from "./types.js";

/** Outlive the 14-day Temporal deadline so a queued start cannot race record expiry. */
export const DATASET_TTL_MS = 15 * 24 * 3600 * 1000;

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
    async rememberDiscovery(numbers: number[]) {
      return use(key, async (r) => {
        const row = await r.read<DatasetJob>(root);
        if (!row || row.value.expires < Date.now()) throw new Error("Expired review dataset");
        if (row.value.discovered) return row.value.discovered;
        await r.write(root, { ...row.value, discovered: numbers }, row.version);
        return numbers;
      });
    },
    async claimInference(pull: number) {
      return use(key, async (r) => {
        const row = await r.read<DatasetJob>(root);
        if (
          !row ||
          row.value.expires < Date.now() ||
          row.value.halted ||
          row.value.startedPulls?.includes(pull)
        )
          return false;
        await r.write(
          root,
          { ...row.value, startedPulls: [...(row.value.startedPulls ?? []), pull] },
          row.version,
        );
        return true;
      });
    },
    async haltInference() {
      await use(key, async (r) => {
        const row = await r.read<DatasetJob>(root);
        if (row && !row.value.halted)
          await r.write(root, { ...row.value, halted: true }, row.version);
      });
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
