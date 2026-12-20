import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireEvidence } from "../../code-review/history/github.js";
import type { RegressionPlan } from "../../code-review/history/regression.js";
import { archive, tree } from "../../code-review/snapshot/harbor.js";
import { materializeReviewSnapshot } from "../../code-review/snapshot/index.js";
import { canonicalJson, sha256 } from "../../lib/hash.js";
import { redactSecrets } from "../../lib/redact.js";
import { dockerSandboxAllowed } from "../../sandbox/local-docker.js";

export const phases = ["base", "review", "parent", "fixed"] as const;
export type Phase = (typeof phases)[number];
export async function replayArchive(
  repository: string,
  token: string,
  plan: RegressionPlan,
  phase: Phase,
) {
  const { baseSha, headSha, proof } = plan.candidate;
  const pair = {
    base: [headSha, baseSha],
    review: [baseSha, headSha],
    parent: [proof.fixSha, plan.parentSha],
    fixed: [plan.parentSha, proof.fixSha],
  } as const;
  const [from, to] = pair[phase];
  const snapshot = await materializeReviewSnapshot(
    { repository, baseSha: from, headSha: to },
    { token },
  );
  const files = new Map(snapshot.files);
  for (const test of plan.tests) files.set(test.path, Buffer.from(test.content, "base64"));
  return archive(tree({ ...snapshot, files }));
}

// Run only test functions overlapping added lines. Collection/setup/teardown errors,
// skips and missing dependencies are not evidence of a regression.
const runner = `
import inspect,json,os,sys,tarfile
os.chdir('/tmp')
os.mkdir('repo')
with tarfile.open(fileobj=sys.stdin.buffer, mode='r|gz') as archive:
    archive.extractall('repo',filter='data')
os.chdir('repo')
sys.path[:0]=[os.getcwd()+'/src',os.getcwd()]
import pytest
changed=json.loads(sys.argv[1])
results={}
errors=[]
class Check:
    def pytest_collection_modifyitems(self,items):
        selected=[]
        for item in items:
            path=item.nodeid.split('::')[0]
            if path not in changed: continue
            lines,start=inspect.getsourcelines(item.obj)
            if any(start<=n<start+len(lines) for n in changed[path]):
                selected.append(item)
        items[:]=selected
    def pytest_runtest_makereport(self,item,call):
        if call.when=='call' and call.excinfo and call.excinfo.errisinstance(ImportError):
            errors.append(item.nodeid)
    def pytest_runtest_logreport(self,report):
        if report.when!='call' and report.failed: errors.append(report.nodeid)
        if report.when!='call' or report.skipped or hasattr(report,'wasxfail'): return
        results[report.nodeid]=report.outcome
status=pytest.main(['-q','-c','/dev/null','--rootdir=.', '--disable-warnings','--tb=no','-p','no:cacheprovider','--',*changed],plugins=[Check()])
if errors or status not in (0,1) or not results or bool(status)!=('failed' in results.values()): sys.exit(2)
print('SELF_BENCH_REPORT:'+json.dumps(results))
`;
const report = z.record(z.string().min(1).max(512), z.enum(["passed", "failed"]));
export type Report = z.infer<typeof report>;
export function regressionImage() {
  const image = process.env.SELFBENCH_REVIEW_PYTEST_IMAGE;
  if (!dockerSandboxAllowed() || !image || !/^sha256:[0-9a-f]{64}$/.test(image))
    throw new Error("Regression sandbox is not configured");
  return image;
}
export async function replay(
  bytes: Buffer,
  plan: RegressionPlan,
  image: string,
  signal: AbortSignal,
): Promise<Report> {
  if (image !== regressionImage()) throw new Error("Regression image changed");
  const name = `selfbench-review-${randomUUID()}`;
  const tests = Object.fromEntries(plan.tests.map((t) => [t.path, t.lines]));
  const args = [
    "run",
    "--rm",
    "-i",
    "--pull=never",
    "--name",
    name,
    "--network=none",
    "--read-only",
    "--user=65534:65534",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--cpus=1",
    "--memory=1g",
    "--memory-swap=1g",
    "--pids-limit=96",
    "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=384m,mode=1777",
    "--log-driver=none",
    "-e",
    "PYTEST_DISABLE_PLUGIN_AUTOLOAD=1",
    "-e",
    "HOME=/tmp",
    "--entrypoint=timeout",
    image,
    "-k",
    "3",
    "80",
    "python",
    "-IB",
    "-c",
    runner,
    JSON.stringify(tests),
  ];
  try {
    const output = await new Promise<string>((resolve, reject) => {
      signal.throwIfAborted();
      const child = execFile(
        "docker",
        args,
        { signal, timeout: 90000, maxBuffer: 512 * 1024 },
        (error, stdout) => {
          if (error) reject(new Error("Regression container failed or exceeded limits"));
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", () => {}).end(bytes);
    });
    const line = output.trimEnd().split("\n").at(-1);
    if (!line?.startsWith("SELF_BENCH_REPORT:")) throw new Error("Missing pytest report");
    try {
      return report.parse(JSON.parse(line.slice("SELF_BENCH_REPORT:".length)));
    } catch {
      throw new Error("Invalid pytest report");
    }
  } finally {
    await new Promise<void>((done) =>
      execFile("docker", ["rm", "-f", name], { timeout: 15000 }, () => done()),
    );
  }
}
export function verified(plan: RegressionPlan, reports: Record<Phase, Report>, image: string) {
  const failures = Object.keys(reports.review)
    .filter(
      (id) =>
        reports.review[id] === "failed" &&
        reports.parent[id] === "failed" &&
        reports.base[id] === "passed" &&
        reports.fixed[id] === "passed",
    )
    .sort();
  requireEvidence(failures.length && failures.length <= 100, "No shared pass/fail/fail/pass test");
  const { candidate, tests, blamedSha, parentSha } = plan;
  const regression = {
    image,
    blamedSha,
    parentSha,
    tests: failures.map(redactSecrets),
    testDigest: sha256(canonicalJson(tests)),
  };
  return {
    ...candidate,
    proof: { ...candidate.proof, regression },
    bug: {
      ...candidate.bug,
      evidence: `${candidate.bug.evidence}\npytest: base PASS → reviewed head FAIL → fix parent FAIL → fix PASS (${failures.length} tests).`,
    },
  };
}
