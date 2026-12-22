import type { Candidate } from "../../code-review/history/index.js";
import type { RegressionPlan } from "../../code-review/history/regression.js";
import type { Member } from "../../db/member-records.js";
import type { Vault } from "../../db/vault.js";

export type Key = Member & { repoId: number; id: string };
export type Job = {
  repository: string;
  githubId: number;
  userGithubId: number;
  expires: number;
  pullNumbers?: number[];
  plan?: RegressionPlan;
  verified: Candidate[];
};
export const workflowId = (orgId: number, repoId: number) =>
  `review-regressions-${orgId}-${repoId}`;
export function regressionJob(vault: Vault, key: Key) {
  const path = `review-regressions/${key.repoId}/${key.id}`;
  const use = vault.memberRecords;
  if (!use) throw new Error("Review generation requires member records");
  return {
    write: (job: Job, version = 0) => use(key, (r) => r.write(path, job, version)),
    async read() {
      const row = await use(key, (r) => r.read<Job>(path));
      if (!row || row.value.expires < Date.now()) throw new Error("Expired review generation");
      return row;
    },
    destroy: () => use(key, (r) => r.destroy(path)),
  };
}
