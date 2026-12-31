import type { Vault } from "../../db/vault.js";
import type { DatasetJob, DatasetKey, PullRecord } from "./types.js";

/** Outlive the 14-day Temporal deadline so a queued start cannot race record expiry. */
export const DATASET_TTL_MS = 15 * 24 * 3600 * 1000;

/**
 * One private job record (frozen scope and inference claims), with one member-vault record
 * for each follow-up lead and original PR candidate.
 */
export function datasetJob(vault: Vault, key: DatasetKey) {
  const use = vault.memberRecords;
  if (!use) throw new Error("Review dataset generation requires member records");
  const root = `review-datasets/${key.repoId}/${key.id}`;
  const pullPath = (pull: number) => `${root}/pulls/${pull}`;
  // Apart from the pull's record, which is read whenever the candidates are shown.
  const diffPath = (pull: number) => `${root}/diffs/${pull}`;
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
    /** True for the one caller that may run a step that calls models. */
    async claimStep(op: string, pull: number) {
      return use(key, async (r) => {
        const row = await r.read<DatasetJob>(root);
        if (
          !row ||
          row.value.expires < Date.now() ||
          row.value.halted ||
          row.value.startedSteps?.some((step) => step.op === op && step.pull === pull)
        )
          return false;
        await r.write(
          root,
          { ...row.value, startedSteps: [...(row.value.startedSteps ?? []), { op, pull }] },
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
    /** Refuse orphan writes after workflow cleanup, even if an API callback outlived its activity. */
    async updatePull(pull: number, change: (record: PullRecord) => PullRecord) {
      await use(key, async (r) => {
        const active = await r.read<DatasetJob>(root);
        if (!active || active.value.expires < Date.now()) throw new Error("Expired review dataset");
        const row = await r.read<PullRecord>(pullPath(pull));
        await r.write(pullPath(pull), change(row?.value ?? {}), row?.version ?? 0);
      });
    },
    /** The candidate's diff, kept for publishing. Refused after cleanup, as `updatePull` is. */
    async saveDiff(pull: number, diff: string) {
      await use(key, async (r) => {
        const active = await r.read<DatasetJob>(root);
        if (!active || active.value.expires < Date.now()) throw new Error("Expired review dataset");
        const row = await r.read(diffPath(pull));
        await r.write(diffPath(pull), { diff }, row?.version ?? 0);
      });
    },
    async readDiff(pull: number) {
      return use(key, async (r) => (await r.read<{ diff: string }>(diffPath(pull)))?.value.diff);
    },
    async readPulls(pulls: readonly number[]) {
      return use(key, async (r) => {
        const rows = await Promise.all(pulls.map((pull) => r.read<PullRecord>(pullPath(pull))));
        return rows.map((row) => row?.value ?? {});
      });
    },
    /** Removes the run's job record and the record of every PR it worked on. Idempotent. */
    async destroy() {
      await use(key, async (r) => {
        const row = await r.read<DatasetJob>(root);
        const pulls = new Set(row?.value.startedSteps?.map(({ pull }) => pull));
        await Promise.all([
          r.destroy(root),
          ...[...pulls].flatMap((pull) => [r.destroy(pullPath(pull)), r.destroy(diffPath(pull))]),
        ]);
      });
    },
  };
}
