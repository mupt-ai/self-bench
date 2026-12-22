import { redactSecrets } from "../../lib/redact.js";
import { type Commit, excluded, GitHub, type Pull, requireEvidence } from "./github.js";
import { fixContext } from "./incident.js";
import type { Candidate, HistoryOptions } from "./index.js";
import { added, edits, file, meaningful, source } from "./patch.js";

export interface RegressionPlan {
  candidate: Candidate;
  parentSha: string;
  blamedSha: string;
  tests: { path: string; lines: number[]; content: string }[];
}

// The changed lines at the fix's first parent, not the most recent file commit.
interface Range {
  startingLine: number;
  endingLine: number;
  commit: { oid: string };
}
async function blame(options: HistoryOptions, sha: string, path: string) {
  const [owner, name] = options.repository.split("/");
  const response = await (options.fetchImpl ?? fetch)("https://api.github.com/graphql", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      authorization: `Bearer ${options.token}`,
      "content-type": "application/json",
      "user-agent": "selfbench",
    },
    body: JSON.stringify({
      query: `query($owner:String!,$name:String!,$sha:GitObjectID!,$path:String!){
      repository(owner:$owner,name:$name){object(oid:$sha){... on Commit {
        blame(path:$path){ranges{startingLine endingLine commit{oid}}}
      }}}}`,
      variables: { owner, name, sha, path },
    }),
  });
  if (!response.ok) throw new Error("GitHub blame unavailable");
  const result = await response.json();
  if (result.errors) throw new Error("GitHub blame failed");
  const ranges: Range[] = result.data?.repository?.object?.blame?.ranges;
  requireEvidence(ranges?.length, "No line history");
  return ranges;
}

export async function traceRegression(
  options: HistoryOptions,
  number: number,
): Promise<RegressionPlan> {
  const api = new GitHub(options);
  const fix = await api.pull(number);
  requireEvidence(!excluded(`${fix.title} ${fix.body}`), "Out of scope");
  const context = fixContext(fix);
  const parentSha = await api.landing(fix);
  const changes = await api.delta(parentSha, fix.merge_commit_sha);
  const testChanges = changes.filter(
    (f) => /(^|\/)(test_[\w.-]+|[\w.-]+_test)\.py$/.test(f.filename) && f.additions,
  );
  requireEvidence(
    testChanges.length && testChanges.length <= 5,
    "Expected one to five pytest files",
  );
  const production = changes.filter((f) => source(f.filename) && !testChanges.includes(f));
  requireEvidence(production.length && production.length <= 5, "Expected a focused production fix");
  const origins = new Map<
    string,
    { path: string; line: number; text: string; replacement: string }
  >();
  for (const change of production) {
    const path = change.filename;
    const ranges = await blame(options, parentSha, path);
    for (const block of edits(change)) {
      const replacement = block.after.map((row) => row.text).join("\n");
      for (const row of block.before) {
        if (!meaningful(row.text) || block.after.some((r) => r.text.trim() === row.text.trim()))
          continue;
        const origin = ranges.find((r) => r.startingLine <= row.line && r.endingLine >= row.line)
          ?.commit.oid;
        requireEvidence(origin && /^[a-f0-9]{40}$/.test(origin), "Missing blame range");
        if (!origins.has(origin)) origins.set(origin, { path, ...row, replacement });
      }
    }
  }
  requireEvidence(origins.size && origins.size <= 5, "Ambiguous or missing blamed lines");
  const links = new Map<number, string>();
  for (const sha of origins.keys()) {
    const linked = (await api.all<Pull>(`commits/${sha}/pulls`)).filter(
      (pr) => pr.merged_at && pr.base.ref === fix.base.ref,
    );
    requireEvidence(linked.length === 1 && linked[0], "Ambiguous blamed PR");
    links.set(linked[0].number, sha);
  }
  const first = [...links.entries()][0];
  requireEvidence(first && links.size === 1 && first[0] !== number, "Multiple introducing PRs");
  const [pullNumber, blamedSha] = first;
  const anchor = origins.get(blamedSha);
  const intro = await api.pull(pullNumber);
  requireEvidence(
    anchor &&
      !excluded(`${intro.title} ${intro.body}`) &&
      intro.base.ref === fix.base.ref &&
      Date.parse(intro.merged_at ?? "") < Date.parse(fix.merged_at ?? ""),
    "Inconsistent introducing PR",
  );
  const landing = await api.landing(intro);
  const landed = await api.delta(landing, intro.merge_commit_sha);
  const diff = await api.compare(landing, intro.head.sha);
  const { path, text, replacement } = anchor;
  const matches = added(file(diff.files, path)).filter((r) => r.text === text);
  requireEvidence(
    matches.length === 1 &&
      matches[0] &&
      added(file(landed, path)).filter((r) => r.text === text).length === 1,
    "No unique introduced line",
  );
  if (intro.merge_commit_sha !== parentSha) {
    const history = await api.get<{ status: string; merge_base_commit: Commit }>(
      `compare/${intro.merge_commit_sha}...${parentSha}?per_page=1`,
    );
    requireEvidence(
      history.status === "ahead" && history.merge_base_commit.sha === intro.merge_commit_sha,
      "Nonlinear history",
    );
  }
  const tests = [];
  for (const change of testChanges) {
    const lines = added(change).map((r) => r.line);
    requireEvidence(lines.length && lines.length <= 500, "No bounded test additions");
    const path = change.filename;
    requireEvidence(
      /^[\w./-]+$/.test(path) && !path.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p)),
      "Unsafe test path",
    );
    const blob = await api.get<{ type: string; encoding: string; content: string; size: number }>(
      `contents/${path}?ref=${fix.merge_commit_sha}`,
    );
    requireEvidence(
      blob.type === "file" && blob.encoding === "base64" && blob.size <= 512 * 1024,
      "Test file unavailable",
    );
    tests.push({ path, lines, content: blob.content });
  }
  return {
    tests,
    blamedSha,
    parentSha,
    candidate: {
      pullNumber,
      source: "incident",
      confidence: "high",
      baseSha: diff.merge_base_commit.sha,
      headSha: intro.head.sha,
      proof: { method: "szz-pytest", fixPullNumber: number, fixSha: fix.merge_commit_sha },
      bug: {
        path,
        line: matches[0].line,
        mechanism: redactSecrets(
          `Faulty code: ${text}\nCorrected to: ${replacement || "(removed)"}`,
        ).slice(0, 1800),
        impact: redactSecrets(context).slice(0, 1400),
        evidence: `Fix #${number} changed ${path}:${anchor.line}, blamed to ${blamedSha}.`,
      },
    },
  };
}
