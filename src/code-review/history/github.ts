import { apiHeaders, GitHubOAuthError } from "../../third_party/github/oauth.js";
import type { HistoryOptions } from "./index.js";

export function excluded(text: string) {
  return /\b(?:security|vulnerabilit\w*|cve|exploit|xss|csrf|rce|injection|prototype[\s_-]*pollution|bypass authentication)\b/i.test(
    text.replace(/\*\*Security review:\*\*[ \t]+not needed:/gi, ""),
  );
}
export class Reject extends Error {}
export function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Reject(reason);
}
export interface Pull {
  number: number;
  title: string;
  body: string | null;
  merged_at: string | null;
  merge_commit_sha: string;
  commits: number;
  review_comments: number;
  user: { login: string; type: string } | null;
  base: { sha: string; ref: string };
  head: { sha: string };
}
export interface FileChange {
  previous_filename?: string;
  filename: string;
  status: string;
  patch?: string;
  additions: number;
  deletions: number;
}
export interface Commit {
  sha: string;
  parents: { sha: string }[];
  commit: { committer: { date: string } };
}
interface Comparison {
  status: string;
  merge_base_commit: { sha: string };
  files: FileChange[];
}
export class GitHub {
  readonly root: string;
  private headers: Record<string, string>;
  private cache = new Map<string, unknown>();
  constructor(private options: HistoryOptions) {
    this.root = (options.githubApiUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.headers = apiHeaders(options.token ?? "");
    if (!options.token) delete this.headers.authorization;
  }
  clear() {
    this.cache.clear();
  }
  async get<T>(path: string): Promise<T> {
    if (this.cache.has(path)) return this.cache.get(path) as T;
    const url = path.startsWith("/search/") ? path : `/repos/${this.options.repository}/${path}`;
    const response = await (this.options.fetchImpl ?? fetch)(this.root + url, {
      headers: this.headers,
      signal: AbortSignal.timeout(30000),
    });
    if (response.status === 404 || response.status === 422)
      throw new Reject(`History unavailable (${response.status})`);
    if (!response.ok)
      throw new GitHubOAuthError(`GitHub history failed (${response.status})`, response.status);
    const data = (await response.json()) as T;
    this.cache.set(path, data);
    return data;
  }
  async all<T>(path: string) {
    const rows: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.get<T[]>(`${path}?per_page=100&page=${page}`);
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    // A full last page is not itself evidence of truncation.
    const next = await this.get<T[]>(`${path}?per_page=100&page=11`);
    if (!next.length) return rows;
    throw new Reject("History exceeds pagination limit");
  }
  async pull(number: number) {
    const pr = await this.get<Pull>(`pulls/${number}`);
    requireEvidence(
      pr.number === number && pr.merged_at && pr.merge_commit_sha && pr.user?.type === "User",
      "Expected merged human pull request",
    );
    return pr;
  }
  async compare(base: string, head: string) {
    const diff = await this.get<Comparison>(`compare/${base}...${head}?per_page=1`);
    requireEvidence(diff.files?.length < 300, "Comparison unavailable or truncated");
    return diff;
  }
  async delta(base: string, head: string) {
    const diff = await this.compare(base, head);
    requireEvidence(
      diff.status === "ahead" && diff.merge_base_commit.sha === base,
      "Nonlinear ancestry",
    );
    return diff.files;
  }
  async landing(pr: Pull) {
    const merge = await this.get<Commit>(`commits/${pr.merge_commit_sha}`);
    const parent = merge.parents[0]?.sha;
    requireEvidence(
      parent &&
        merge.parents.length <= 2 &&
        (!merge.parents[1] || merge.parents[1].sha === pr.head.sha),
      "Ambiguous merge",
    );
    // A multi-commit squash and the tip of a rebase both have one parent.
    // Only use that parent if its delta covers the entire original PR, not
    // just the final replayed commit. Ambiguous or unavailable patches fail closed.
    if (merge.parents.length === 1 && pr.commits !== 1) {
      const original = await this.all<FileChange>(`pulls/${pr.number}/files`);
      const landed = await this.delta(parent, pr.merge_commit_sha);
      const byPath = new Map(landed.map((file) => [file.filename, file]));
      requireEvidence(
        original.length > 0 &&
          original.length === landed.length &&
          original.every((file) => sameChanges(file, byPath.get(file.filename))),
        "Single-parent landing does not match the complete PR",
      );
    }
    return parent;
  }
}

// A squash onto a newer base may shift lines and change surrounding context.
// Match the ordered additions/removals verbatim, including whitespace, and
// check the totals on both sides so a truncated patch never proves coverage.
function sameChanges(original: FileChange, landed: FileChange | undefined) {
  if (
    !landed ||
    original.status !== landed.status ||
    original.previous_filename !== landed.previous_filename ||
    original.additions !== landed.additions ||
    original.deletions !== landed.deletions
  )
    return false;
  function rows(file: FileChange) {
    if (!file.patch?.startsWith("@@ ")) return;
    const changes = file.patch.split("\n").filter((line) => /^[+-]/.test(line));
    const added = changes.filter((line) => line.startsWith("+")).length;
    if (changes.length && added === file.additions && changes.length - added === file.deletions)
      return changes;
  }
  const expected = rows(original),
    actual = rows(landed);
  return expected && actual && expected.every((line, index) => line === actual[index]);
}
