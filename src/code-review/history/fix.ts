import { hasPossibleReviewSecret } from "../snapshot/privacy.js";
import { type FileChange, type GitHub, type Pull, Reject, requireEvidence } from "./github.js";
import type { FollowupLead } from "./index.js";
import { excluded, sharedPatch } from "./share.js";

const PATCH_LIMIT = 24_000;
const MENTION_LIMIT = 10;

/** A later pull request that may correct an earlier one, as far as models may read it. */
export interface Fix {
  pull: Pull;
  description: string;
  patch: string;
  /** What the fix was written against; the bug is present here. */
  baseSha: string;
  files: FileChange[];
  /** Earlier merged pull requests its description refers to. */
  mentioned: Pull[];
}

export async function readFix(api: GitHub, repository: string, number: number): Promise<Fix> {
  const pull = await api.pull(number);
  const description = (pull.body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\r/g, "")
    .trim();
  const text = `${pull.title}\n${description}`;
  requireEvidence(!excluded(text), "Security-related changes are left out");
  requireEvidence(!hasPossibleReviewSecret(text), "Its description may contain a secret");
  const { baseSha, files } = await api.change(pull);
  const patch = sharedPatch(files, PATCH_LIMIT);
  requireEvidence(patch, "Its changes cannot be shared with a model");
  const mentioned = await mentions(api, repository, pull, text);
  return { pull, description, patch, baseSha, files, mentioned };
}

/** Whether `original` could have introduced what `fix` corrects. */
export function precedes(original: Pull, fix: Pull) {
  return (
    original.number !== fix.number &&
    original.base.ref === fix.base.ref &&
    Date.parse(original.merged_at ?? "") < Date.parse(fix.merged_at ?? "")
  );
}

/** Same-repository pull requests named by number, link or full commit ID. */
async function mentions(api: GitHub, repository: string, fix: Pull, text: string) {
  const named = [
    ...text.matchAll(/(?:([\w.-]+\/[\w.-]+)(?:\/pull\/|#)|(?<![\w/])#)(\d+)\b/g),
  ].flatMap(([, repo, number]) =>
    !repo || repo.toLowerCase() === repository.toLowerCase() ? [Number(number)] : [],
  );
  const commits = text.match(/\b[a-f0-9]{40}\b/g) ?? [];
  const reads = [
    ...[...new Set(commits)].map((sha) => () => api.pullOf(sha)),
    ...[...new Set(named)].map((number) => () => api.pull(number)),
  ];
  const found = new Map<number, Pull>();
  for (const read of reads.slice(0, MENTION_LIMIT)) {
    const pr = await read().catch((error) => {
      // An issue number, an unmerged pull request or a commit from elsewhere.
      if (error instanceof Reject) return undefined;
      throw error;
    });
    if (pr && precedes(pr, fix) && !excluded(pr.title)) found.set(pr.number, pr);
  }
  return [...found.values()];
}

/** Pins the original pull request at its final head before merge, with the fix as private proof. */
export async function leadFrom(api: GitHub, fix: Fix, original: number): Promise<FollowupLead> {
  const pr = await api.pull(original);
  requireEvidence(precedes(pr, fix.pull), "The original pull request did not merge first");
  requireEvidence(
    !excluded(`${pr.title} ${pr.body ?? ""}`),
    "Security-related changes are left out",
  );
  const { baseSha } = await api.change(pr);
  return {
    pullNumber: pr.number,
    baseSha,
    headSha: pr.head.sha,
    proof: {
      method: /\brevert(?:s|ed)?\b/i.test(fix.pull.title) ? "revert" : "follow-up-fix",
      fixPullNumber: fix.pull.number,
      fixSha: fix.pull.merge_commit_sha,
    },
    context: `${fix.pull.title}\n${fix.description}`.slice(0, 3000),
    patch: fix.patch,
  };
}
