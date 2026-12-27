import { hasPossibleReviewSecret, isReviewablePath } from "../snapshot/privacy.js";
import { excluded, type GitHub, type Pull, Reject, requireEvidence } from "./github.js";
import { fixContext, incident } from "./incident.js";
import type { Evidence } from "./index.js";

export interface FollowupLead {
  pullNumber: number;
  baseSha: string;
  headSha: string;
  proof: Evidence;
  context: string;
  patch: string;
}

const sha = /^[a-f0-9]{40}$/;
const followup = /\b(?:fix(?:es|ed)?|revert(?:s|ed)?|regression|regressed)\b/i;
const revert = /\bThis reverts commit ([a-f0-9]{40})\b/i;

/** A bounded, interleaved queue so fixes cannot crowd reverts out of a small batch. */
export async function discoverFollowups(api: GitHub, repository: string, limit: number) {
  async function search(term: string) {
    const query = encodeURIComponent(`repo:${repository} is:pr is:merged ${term} in:title`);
    const result = await api.get<{
      incomplete_results: boolean;
      items: Pick<Pull, "number" | "title" | "body">[];
    }>(`/search/issues?q=${query}&sort=created&order=desc&per_page=50`);
    if (result.incomplete_results) throw new Error("GitHub returned incomplete search results");
    return result.items.filter((pr) => !excluded(`${pr.title} ${pr.body ?? ""}`));
  }
  const feeds = await Promise.all([search("fix"), search("revert"), search("regression")]);
  const numbers = new Set<number>();
  for (let i = 0; i < 50 && numbers.size < limit; i++) {
    for (const feed of feeds) {
      const pr = feed[i];
      if (pr && numbers.size < limit) numbers.add(pr.number);
    }
  }
  return [...numbers];
}

function linkedOriginal(context: string, repository: string) {
  const refs = new Set<number>();
  for (const match of context.matchAll(
    /\b(?:introduced by|caused by|regression (?:from|in)|regressed (?:by|in)|reverts?|reverting)\s+[`"']?(?:(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:\/pull\/|#)|(?:(?:PR|pull request)\s+)?#)(\d+)\b/gi,
  )) {
    requireEvidence(
      !match[1] || match[1].toLowerCase() === repository.toLowerCase(),
      "Cross-repository attribution",
    );
    refs.add(Number(match[2]));
    const rest = context.slice(match.index + match[0].length);
    // “Introduced by #7 or #8” is ambiguous, not a nomination of the first result.
    if (/^[ \t]*(?:or|and|,|\/)\s*(?:PR\s*)?#\d+\b/i.test(rest))
      throw new Reject("Conflicting introducing PRs");
  }
  requireEvidence(refs.size <= 1, "Conflicting introducing PRs");
  return [...refs][0];
}

/** A later change is a lead, never verification. Preserve the actual landed follow-up changes. */
export async function mineFollowup(
  api: GitHub,
  repository: string,
  number: number,
): Promise<FollowupLead> {
  const fix = await api.pull(number);
  const context = fixContext(fix);
  requireEvidence(followup.test(context) && !excluded(context), "Out of scope");
  const parent = await api.landing(fix);
  const delta = await api.delta(parent, fix.merge_commit_sha);
  requireEvidence(
    delta.length > 0 &&
      delta.every(
        (f) =>
          f.patch &&
          isReviewablePath(f.filename) &&
          (!f.previous_filename || isReviewablePath(f.previous_filename)),
      ),
    "Follow-up patch unavailable",
  );
  const patch = delta.map((f) => `${f.status}: ${f.filename}\n${f.patch}`).join("\n\n");
  requireEvidence(
    patch.length <= 24000 &&
      !excluded(patch) &&
      !hasPossibleReviewSecret(patch) &&
      !hasPossibleReviewSecret(context),
    "Follow-up patch too large or out of scope",
  );
  const reverted = revert.exec(context)?.[1]?.toLowerCase();
  let original = linkedOriginal(context, repository);
  if (reverted) {
    const linked = (await api.all<Pull>(`commits/${reverted}/pulls`)).filter(
      (pr) =>
        pr.number !== number &&
        pr.base.ref === fix.base.ref &&
        pr.merged_at &&
        (pr.merge_commit_sha === reverted || pr.head.sha === reverted),
    );
    requireEvidence(
      linked.length === 1 && (!original || original === linked[0]?.number),
      "Ambiguous revert target",
    );
    original = linked[0]?.number;
  }
  if (!original) {
    // No explicit attribution: require the existing strict same-line lineage checks.
    try {
      original = (await incident(api, fix, repository)).pullNumber;
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      throw new Reject("No unambiguous original PR for this follow-up");
    }
  }
  const pr = await api.pull(original);
  requireEvidence(
    pr.number !== fix.number &&
      pr.base.ref === fix.base.ref &&
      Date.parse(pr.merged_at ?? "") < Date.parse(fix.merged_at ?? "") &&
      !excluded(`${pr.title} ${pr.body ?? ""}`),
    "Inconsistent introducing PR",
  );
  const landing = await api.landing(pr);
  if (pr.merge_commit_sha !== parent) await api.delta(pr.merge_commit_sha, parent);
  const compared = await api.compare(landing, pr.head.sha);
  const baseSha = compared.merge_base_commit.sha;
  requireEvidence(
    sha.test(baseSha) &&
      sha.test(pr.head.sha) &&
      baseSha !== pr.head.sha &&
      compared.files.length > 0,
    "Pre-merge review point unavailable",
  );
  return {
    pullNumber: pr.number,
    baseSha,
    headSha: pr.head.sha,
    proof: {
      method: reverted || /\brevert(?:s|ed)?\b/i.test(fix.title) ? "revert" : "follow-up-fix",
      fixPullNumber: number,
      fixSha: fix.merge_commit_sha,
    },
    context: context.slice(0, 3000),
    patch,
  };
}
