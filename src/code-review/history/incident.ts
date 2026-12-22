import { redactSecrets } from "../../lib/redact.js";
import { type Commit, excluded, type GitHub, type Pull, requireEvidence } from "./github.js";
import type { Candidate } from "./index.js";
import { added, edits, file, meaningful, replacement, source } from "./patch.js";

export async function incidentCandidates(
  api: GitHub,
  repository: string,
  page: number,
  remaining: number,
) {
  async function search(filter: string) {
    const query = encodeURIComponent(`repo:${repository} is:pr is:merged ${filter}`);
    const result = await api.get<{
      items: Pick<Pull, "number" | "title" | "body">[];
      total_count: number;
      incomplete_results: boolean;
    }>(`/search/issues?q=${query}&sort=updated&order=desc&per_page=100&page=${page}`);
    if (result.incomplete_results) throw new Error("GitHub returned incomplete search results");
    return {
      rows: result.items.filter((item) => !excluded(`${item.title} ${item.body}`)),
      more: page * 100 < result.total_count,
    };
  }
  const linked = await search('"introduced" in:body');
  const explicit = linked.rows.filter((item) =>
    /(?:regression|introduced|regressed).{0,50}(?:#|\/pull\/)\d+/i.test(item.body ?? ""),
  );
  const fixes =
    explicit.length < remaining ? await search("fix in:title") : { rows: [], more: false };
  return {
    numbers: [...explicit, ...fixes.rows, ...linked.rows].map((item) => item.number),
    more: linked.more || fixes.more,
  };
}

function attribution(text: string, repository: string) {
  const refs = new Set<number>();
  for (const line of text.split("\n")) {
    const cue = /\b(?:introduced|caused|regression|regressed|revert(?:s|ed)?|broke[n]?)\b/i.exec(
      line,
    );
    if (!cue) continue;
    const rest = line.slice(cue.index);
    for (const ref of rest.matchAll(/(?:([\w.-]+\/[\w.-]+)(?:\/pull\/|#)|#)(\d+)/g)) {
      requireEvidence(
        !ref[1] || ref[1].toLowerCase() === repository.toLowerCase(),
        "Cross-repository attribution",
      );
      refs.add(Number(ref[2]));
    }
  }
  requireEvidence(refs.size <= 1, "Conflicting introducing PRs");
  return [...refs][0];
}
export function fixContext(fix: Pull) {
  const context = `${fix.title}\n${fix.body ?? ""}`
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\r/g, "")
    .trim();
  requireEvidence(
    !/\b(?:typo|docs?|documentation|spelling|lint|formatting|changelog)\b/i.test(fix.title),
    "Nonfunctional fix",
  );
  requireEvidence(
    /\b(?:fix(?:es|ed)?|regression|revert|crash|incident|incorrect|bug)\b/i.test(fix.title) ||
      /\b(?:regression|introduced by|incident)\b/i.test(context),
    "Not a bug fix",
  );
  return context;
}
export async function incident(api: GitHub, fix: Pull, repository: string): Promise<Candidate> {
  const context = fixContext(fix);
  const explicit = attribution(context, repository);
  const parent = await api.landing(fix);
  const fixes = (await api.delta(parent, fix.merge_commit_sha)).filter((f) => source(f.filename));
  const change = fixes[0];
  requireEvidence(change && fixes.length === 1, "Expected one production file");
  const blocks = edits(change).filter((edit) => edit.before.length > 0);
  const block = blocks[0];
  requireEvidence(block && blocks.length === 1, "Expected one localized fix");
  const { before, after } = replacement(block);
  // A later expansion of a list is not evidence the previous entry was faulty.
  const list = /["'`]([\w-]+(?:,[\w-]+){2,})["'`]/.exec(before)?.[1];
  const updated = new Set(after.match(/[\w-]+/g));
  requireEvidence(
    explicit || !list?.split(",").every((word) => updated.has(word)),
    "Additive list edit",
  );
  const path = change.filename;
  // First file-touching commit gives a bounded, conservative blame fallback for squash merges.
  const history = await api.get<Commit[]>(
    `commits?sha=${parent}&path=${encodeURIComponent(path)}&per_page=1`,
  );
  const tip = history[0]?.sha;
  requireEvidence(tip, "Missing file lineage");
  let number = explicit;
  if (!number) {
    const linked = (await api.all<Pull>(`commits/${tip}/pulls`)).filter(
      (pr) => pr.merged_at && pr.base.ref === fix.base.ref,
    );
    requireEvidence(linked.length === 1, "Ambiguous file history");
    number = linked[0]?.number;
  }
  requireEvidence(number && number !== fix.number, "No introducing PR");
  const intro = await api.pull(number);
  requireEvidence(
    !excluded(`${intro.title} ${intro.body}`) &&
      intro.base.ref === fix.base.ref &&
      Date.parse(intro.merged_at ?? "") < Date.parse(fix.merged_at ?? ""),
    "Inconsistent introducing PR",
  );
  const landing = await api.landing(intro);
  const landed = added(file(await api.delta(landing, intro.merge_commit_sha), path));
  const candidates = block.before.filter(
    (r) => meaningful(r.text) && landed.some((a) => a.text === r.text),
  );
  const anchor = candidates[0];
  requireEvidence(
    anchor && landed.filter((r) => r.text === anchor.text).length === 1,
    "Unproven or ambiguous removed line",
  );
  const original = landed.find((r) => r.text === anchor.text);
  requireEvidence(original, "Missing landed line");
  // Verify line identity, not just equal spelling elsewhere. Map old coordinates
  // through all intervening insertions and deletions in the net delta.
  let expected = original.line;
  if (tip !== intro.merge_commit_sha) {
    const intervening = (await api.delta(intro.merge_commit_sha, parent)).find(
      (f) => f.filename === path,
    );
    if (intervening) {
      for (const edit of edits(intervening)) {
        requireEvidence(
          !edit.before.some((r) => r.line === original.line) &&
            !edit.after.some((r) => r.line === anchor.line),
          "Line changed since attribution",
        );
        expected +=
          edit.after.filter((r) => r.line < anchor.line).length -
          edit.before.filter((r) => r.line < original.line).length;
      }
    }
  }
  requireEvidence(expected === anchor.line, "Unrelated line with matching text");
  const diff = await api.compare(landing, intro.head.sha);
  const matches = added(file(diff.files, path)).filter((r) => r.text === anchor.text);
  const reviewed = matches[0];
  requireEvidence(reviewed && matches.length === 1, "No unique pre-merge addition");
  return {
    source: "incident",
    pullNumber: number,
    baseSha: diff.merge_base_commit.sha,
    headSha: intro.head.sha,
    confidence: explicit ? "high" : "medium",
    proof: {
      fixPullNumber: fix.number,
      fixSha: fix.merge_commit_sha,
      method: explicit ? "explicit" : "line-history",
    },
    bug: {
      path,
      line: reviewed.line,
      mechanism: redactSecrets(`Faulty code: ${before}\nCorrected to: ${after}`),
      impact: redactSecrets(context).slice(0, 1400),
      evidence: redactSecrets(
        `Fix #${fix.number} replaces introduced line ${anchor.line} in ${path}: ${block.before
          .map((r) => `-${r.text}`)
          .concat(block.after.map((r) => `+${r.text}`))
          .join("\n")}`,
      ),
    },
  };
}
