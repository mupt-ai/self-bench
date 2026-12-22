import { redactSecrets } from "../../lib/redact.js";
import {
  type Commit,
  excluded,
  type GitHub,
  type Pull,
  Reject,
  requireEvidence,
} from "./github.js";
import type { Candidate } from "./index.js";
import { added, edits, file, meaningful, replacement, source } from "./patch.js";

interface Comment {
  id: number;
  pull_request_url: string;
  user: Pull["user"];
  body: string;
  in_reply_to_id?: number;
  pull_request_review_id: number;
  original_commit_id: string;
  original_line: number | null;
  original_start_line: number | null;
  side: string;
  path: string;
  diff_hunk: string;
  created_at: string;
  updated_at: string;
}
interface Review {
  id: number;
  commit_id: string;
  submitted_at: string;
  state: string;
}
function substantive(body: string) {
  return (
    !excluded(body) &&
    body.trim().length >= 32 &&
    !/^\W*(?:nit(?:pick)?\b|style\b|thanks\b|lgtm\b|done\b|fixed\b|ack\b|resolved\b|good catch\b)/i.test(
      body,
    ) &&
    /\b(?:crash\w*|fail\w*|wrong|incorrect\w*|broken|break\w*|bug|invalid|error\w*|\w+Error|stale|missing|otherwise|regression|undefined|null|none|exception|leak\w*|raise[sd]?|throw[sn]?|unexpected\w*|doesn.t|won.t|cannot|lost|never|infinite|duplicate\w*|race|overflow\w*|corrupt\w*|hang\w*)\b/i.test(
      body,
    )
  );
}
// An applied suggestion can bind an exception or add a trailing explanation. Require
// the complete suggested expression, not just shared words somewhere in the file.
function adopted(suggestion: string, after: string) {
  const code = after
    .split("\n")
    .filter((line) => !/^\s*(?:#|\/\/)/.test(line))
    .join("\n")
    .trim();
  return (
    code === suggestion ||
    (/^except [\w.]+:$/.test(suggestion) && code.replace(/ as \w+:$/, ":") === suggestion)
  );
}
function candidate(c: Comment, expanded: boolean) {
  return (
    !c.in_reply_to_id &&
    (c.user?.type === "User" || (expanded && c.user?.type === "Bot")) &&
    c.side === "RIGHT" &&
    c.original_line &&
    (!c.original_start_line ||
      c.original_start_line === c.original_line ||
      (expanded &&
        c.original_start_line < c.original_line &&
        c.original_line - c.original_start_line < 12)) &&
    source(c.path) &&
    substantive(c.body)
  );
}
export async function feedbackCandidates(api: GitHub, page: number, includeBots = false) {
  const batch = await api.get<Comment[]>(
    `pulls/comments?sort=created&direction=desc&per_page=100&page=${page}`,
  );
  const numbers = batch
    .filter((c) => candidate(c, includeBots))
    .sort(
      (a, b) => Number(b.body.includes("```suggestion")) - Number(a.body.includes("```suggestion")),
    )
    .map((c) => Number(c.pull_request_url.split("/").at(-1)))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  return { numbers, more: batch.length === 100 };
}
export function comments(api: GitHub, pr: Pull) {
  return mineFeedback(api, pr, false);
}

// In dataset mode compare the reviewed revision with the final revision, not only the
// very next commit. A surviving replacement is evidence for a person, not a verdict.
export function addressedFeedback(api: GitHub, pr: Pull) {
  requireEvidence(!excluded(`${pr.title} ${pr.body}`), "Out of scope");
  return mineFeedback(api, pr, true);
}
async function mineFeedback(api: GitHub, pr: Pull, expanded: boolean) {
  requireEvidence(
    pr.review_comments && (expanded || pr.commits > 1) && pr.commits < 250,
    "Missing or incomplete review history",
  );
  const notes = (await api.all<Comment>(`pulls/${pr.number}/comments`)).filter(
    (c) => candidate(c, expanded) && c.user?.login !== pr.user?.login,
  );
  requireEvidence(notes.length, "No substantive inline feedback");
  const commits = await api.all<Commit>(`pulls/${pr.number}/commits`);
  requireEvidence(
    commits.length === pr.commits && commits.at(-1)?.sha === pr.head.sha,
    "Incomplete PR timeline",
  );
  const reviews = await api.all<Review>(`pulls/${pr.number}/reviews`);
  const rows: Candidate[] = [];
  let reason = "No validated feedback";
  for (const note of notes) {
    try {
      const review = reviews.find((r) => r.id === note.pull_request_review_id);
      const head = note.original_commit_id;
      requireEvidence(
        review && review.state !== "DISMISSED" && review.commit_id === head,
        "Stale or dismissed review",
      );
      const index = commits.findIndex((c) => c.sha === head);
      // Squashes can remove the reviewed commit from the PR list. Require the
      // review and diff to bind it to this PR, and a common fork point below.
      const current =
        commits[index] ?? (expanded ? await api.get<Commit>(`commits/${head}`) : undefined);
      const next = expanded ? commits.at(-1) : commits[index + 1];
      requireEvidence(
        current &&
          next &&
          next.sha !== head &&
          (expanded ||
            commits
              .slice(index + 1)
              .every(
                (c, i) => c.parents.length === 1 && c.parents[0]?.sha === commits[index + i]?.sha,
              )),
        "Ambiguous post-review ancestry",
      );
      const time = Date.parse(review.submitted_at);
      const fixTime = Date.parse(next.commit.committer.date);
      requireEvidence(
        Date.parse(current.commit.committer.date) <= Date.parse(note.created_at) &&
          Date.parse(note.created_at) <= time &&
          time < fixTime &&
          Date.parse(note.updated_at) <= (expanded ? Math.min(time + 2000, fixTime - 1) : time) &&
          fixTime <= Date.parse(pr.merged_at ?? ""),
        "Stale or edited feedback",
      );
      const path = note.path,
        line = note.original_line;
      const diff = await api.compare(await api.landing(pr), head);
      const baseSha = diff.merge_base_commit.sha;
      requireEvidence(!commits.some((c) => c.sha === baseSha), "Base includes PR commits");
      const anchor = added(file(diff.files, path)).find((r) => r.line === line);
      requireEvidence(
        anchor &&
          meaningful(anchor.text) &&
          note.diff_hunk.split("\n").at(-1) === `+${anchor.text}`,
        "Original comment not on reviewed addition",
      );
      let changes: ReturnType<typeof edits>;
      if (expanded && index < 0) {
        const final = await api.compare(await api.landing(pr), next.sha);
        requireEvidence(final.merge_base_commit.sha === baseSha, "Rebased onto different base");
        // Both patches are relative to the same fork. Limit this path to a
        // replacement at the same introduced line, never a three-dot diff of siblings.
        const revised = added(file(final.files, path)).find((r) => r.line === line);
        requireEvidence(revised && meaningful(revised.text), "Missing revised anchor");
        const original = added(file(diff.files, path));
        const revisedRows = added(file(final.files, path));
        requireEvidence(
          original.length === revisedRows.length &&
            original.every(
              (row, i) =>
                row.line === revisedRows[i]?.line &&
                (row.line === line || row.text === revisedRows[i]?.text),
            ),
          "Unrelated rewrite",
        );
        changes = [{ before: [anchor], after: [revised] }];
      } else changes = edits(file(await api.delta(head, next.sha), path));
      const fix = changes.find((e) =>
        e.before.some((r) => r.line === line && r.text === anchor.text),
      );
      requireEvidence(
        fix && fix.before.length <= (expanded ? 12 : 5) && fix.after.length <= (expanded ? 24 : 12),
        "No localized replacement at comment",
      );
      const { before, after } = replacement(fix);
      const suggestions = [...note.body.matchAll(/```suggestion[^\n]*\n([\s\S]*?)```/g)];
      const exact = suggestions.length === 1 && suggestions[0]?.[1]?.trim() === after.trim();
      requireEvidence(
        exact ||
          ((expanded || fix.before.length === 1) &&
            (!suggestions.length ||
              (suggestions.length === 1 && adopted(suggestions[0]?.[1]?.trim() ?? "", after)))),
        "Ambiguous or unapplied suggestion",
      );
      if (next.sha !== pr.head.sha) {
        const final = edits(file(await api.delta(head, pr.head.sha), path));
        requireEvidence(
          final.some(
            (e) =>
              e.before.some((r) => r.line === line) &&
              e.after.map((r) => r.text).join("\n") === after,
          ),
          "Replacement did not survive",
        );
      }
      const impact = note.body.replace(/```suggestion[\s\S]*?```/g, "").trim();
      requireEvidence(substantive(impact), "No functional explanation");
      rows.push({
        source: "comment",
        confidence: exact ? "high" : "medium",
        pullNumber: pr.number,
        baseSha,
        headSha: head,
        proof: {
          method: exact ? "suggestion" : "replacement",
          commentId: note.id,
          ...(expanded && note.user
            ? { reviewer: { login: note.user.login, type: note.user.type } }
            : {}),
          reviewId: review.id,
          submittedAt: review.submitted_at,
          fixPullNumber: pr.number,
          fixSha: next.sha,
        },
        bug: {
          path,
          line: anchor.line,
          mechanism: redactSecrets(`Faulty code: ${before}\nCorrected to: ${after}`),
          impact: redactSecrets(impact).slice(0, 1400),
          evidence: redactSecrets(
            `Review comment ${note.id} followed by ${next.sha}:\n-${before}\n+${after}`,
          ),
        },
      });
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      reason = error.message;
    }
  }
  requireEvidence(rows.length, reason);
  return rows;
}
