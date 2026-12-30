import { apiHeaders, GitHubOAuthError } from "../../third_party/github/oauth.js";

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
  changed_files: number;
  base: { ref: string };
  head: { sha: string };
}
export interface FileChange {
  filename: string;
  previous_filename?: string;
  patch?: string;
}
export interface Commit {
  sha: string;
  parents: { sha: string }[];
  commit: { message: string; committer: { date: string } };
}
interface BlameRange {
  startingLine: number;
  endingLine: number;
  commit: { oid: string; messageHeadline: string; committedDate: string };
}
export interface HistoryOptions {
  repository: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

const BLAME = `query($owner:String!,$name:String!,$sha:GitObjectID!,$path:String!){repository(owner:$owner,name:$name){object(oid:$sha){...on Commit{blame(path:$path){ranges{startingLine endingLine commit{oid messageHeadline committedDate}}}}}}}`;

/** Read-only GitHub.com history for one repository. Answers are cached for one step's lifetime. */
export class GitHub {
  private cache = new Map<string, unknown>();
  constructor(private options: HistoryOptions) {}

  async get<T>(path: string): Promise<T> {
    if (this.cache.has(path)) return this.cache.get(path) as T;
    const data = await this.request<T>(
      path.startsWith("/") ? path : `/repos/${this.options.repository}/${path}`,
    );
    this.cache.set(path, data);
    return data;
  }

  /** A merged pull request. */
  async pull(number: number) {
    const pr = await this.get<Pull>(`pulls/${number}`);
    requireEvidence(pr.merged_at && pr.merge_commit_sha, "Not a merged pull request");
    return pr;
  }

  /** The merged pull request a commit on the base branch came from. */
  async pullOf(sha: string) {
    const merged = (await this.get<Pull[]>(`commits/${sha}/pulls`)).filter((pr) => pr.merged_at);
    const found =
      merged.find((pr) => pr.merge_commit_sha === sha) ??
      (merged.length === 1 ? merged[0] : undefined);
    return found && this.pull(found.number);
  }

  /** A pull request's own changes: its final head against the commit it left its base branch at. */
  async change(pr: Pull) {
    const landed = await this.get<Commit>(`commits/${pr.merge_commit_sha}`);
    const before = landed.parents[0]?.sha;
    requireEvidence(before, "Merge history unavailable");
    const { merge_base_commit, files } = await this.get<{
      merge_base_commit: { sha: string };
      files?: FileChange[];
    }>(`compare/${before}...${pr.head.sha}?per_page=1`);
    // A fast-forward leaves only the last commit after `before`, and GitHub lists at most 300 files.
    requireEvidence(
      files?.length && files.length === pr.changed_files,
      "Pull request changes could not be read in full",
    );
    return { baseSha: merge_base_commit.sha, files };
  }

  async blame(sha: string, path: string): Promise<BlameRange[]> {
    const [owner, name] = this.options.repository.split("/");
    const { data } = await this.request<{
      data?: { repository?: { object?: { blame?: { ranges: BlameRange[] } } } };
    }>("/graphql", { query: BLAME, variables: { owner, name, sha, path } });
    return data?.repository?.object?.blame?.ranges ?? [];
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const { token, fetchImpl = fetch } = this.options;
    const { authorization, ...headers } = apiHeaders(token ?? "");
    const response = await fetchImpl(`https://api.github.com${path}`, {
      headers: { ...headers, ...(token && { authorization }) } as Record<string, string>,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    });
    if (response.status === 404 || response.status === 422)
      throw new Reject(`History unavailable (${response.status})`);
    if (!response.ok)
      throw new GitHubOAuthError(`GitHub history failed (${response.status})`, response.status);
    return (await response.json()) as T;
  }
}
