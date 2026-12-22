import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parse } from "smol-toml";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import type { ReviewCase } from "../src/code-review/history/index.js";
import { runReview } from "../src/code-review/runner.js";
import {
  buildReviewDataset,
  materializeReviewSnapshot,
  withReviewSnapshot,
} from "../src/code-review/snapshot/index.js";
import { freezeImportedTask } from "../src/evaluation/benchmarks/import.js";
import { indexDataset } from "../src/evaluation/benchmarks/import-archive.js";
import { loadTask, resolveAgentNetwork } from "../src/harnesses/native/task-config.js";
import { runNativeTrial } from "../src/harnesses/native/trial-runner.js";
import { extractRegularArchive } from "../src/lib/archive.js";

async function fixture(root: string) {
  const cwd = join(root, "source");
  await mkdir(cwd);
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  }
  git("init", "--quiet", "--template=");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", "https://remote-canary.invalid/");
  function commit(message: string) {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  await writeFile(join(cwd, "price.ts"), "return price\n");
  const baseSha = commit("base-canary");
  await writeFile(join(cwd, "price.ts"), "return price + fee\n");
  await writeFile(join(cwd, ".gitattributes"), "price.ts export-ignore\nmessage export-subst\n");
  await writeFile(join(cwd, "message"), "$Format:%B$");
  await writeFile(join(cwd, "binary"), Buffer.from([0, 255, 0]));
  await symlink("price.ts", join(cwd, "alias"));
  const headSha = commit("comment-canary");
  await writeFile(join(cwd, "price.ts"), "return price + (fee ?? 0) // fix-canary\n");
  await writeFile(join(cwd, "later"), "later-canary");
  const future = commit("future-canary");
  git("tag", "future-tag-canary");
  git("replace", headSha, future);
  const seed: ReviewCase = {
    id: "seed-canary",
    source: "comment",
    pullNumber: 1,
    confidence: "high",
    repository: "private/repository-canary",
    baseSha,
    headSha,
    provenance: [{ fixSha: future, fixPullNumber: 2, method: "replacement" }],
    bugs: [
      {
        id: "private-canary",
        path: "price.ts",
        line: 1,
        mechanism: "missing fee",
        impact: "NaN",
        evidence: "comment-canary",
      },
    ],
  };
  return { seed, localRepo: cwd };
}

async function roundtrip(root: string, bytes: Buffer) {
  const artifacts = new LocalArtifactStore(join(root, "storage"));
  await artifacts.put("upload", bytes, "application/gzip");
  const materialize = await indexDataset(artifacts, ["upload"], "staging", []);
  const dataset = join(root, "dataset");
  await materialize(dataset);
  const { tasks } = parse(await readFile(join(dataset, "dataset.toml"), "utf8")) as {
    tasks: [{ name: string }];
  };
  const { name } = tasks[0];
  const slug = name.slice(name.indexOf("/") + 1);
  await materialize(dataset, slug);
  const { task, archive } = await freezeImportedTask(
    dataset,
    slug,
    name,
    join(root, "bundle"),
    {},
    "private",
  );
  expect(task.judge?.required).toEqual(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
  const trial = join(root, "trial");
  await mkdir(trial);
  await extractRegularArchive(archive, trial);
  return loadTask(join(trial, "harbor-task"));
}

test("review snapshot is only the exact pair of commits, never a checkout, history or grader", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-canary-"));
  try {
    const { seed, localRepo } = await fixture(root);
    const snapshot = await materializeReviewSnapshot(seed, { localRepo });
    expect(snapshot.diff).toContain("-return price\n+return price + fee");
    expect(snapshot.files.get("binary")).toEqual(Buffer.from([0, 255, 0]));
    expect(snapshot.files.get("message")?.toString()).toBe("$Format:%B$");
    expect(snapshot.files.get("price.ts")?.toString()).toBe("return price + fee\n");
    expect(snapshot.files.has("later")).toBe(false);
    await expect(
      materializeReviewSnapshot({ ...seed, headSha: "HEAD" }, { localRepo }),
    ).rejects.toThrow("Invalid review");
    await expect(buildReviewDataset({ ...seed, headSha: seed.baseSha }, snapshot)).rejects.toThrow(
      "matching review point",
    );
    const bytes = await buildReviewDataset(seed, snapshot);
    const task = await roundtrip(root, bytes);
    expect(task.verifierMode).toBe("separate");
    expect(task.verifierTestsBundled).toBe(true);
    expect(resolveAgentNetwork(task.config, ["gateway.invalid", "judge.invalid"])).toEqual({
      mode: "no-network",
    });
    const env = join(task.directory, "environment");
    expect((await readdir(env)).sort()).toEqual(["Dockerfile", "repo.tar.gz", "review.diff"]);
    const repo = join(env, "repo.tar.gz");
    const solver = [
      task.instruction,
      JSON.stringify(task.config),
      await readFile(join(env, "Dockerfile"), "utf8"),
      await readFile(join(env, "review.diff"), "utf8"),
      gunzipSync(await readFile(repo)).toString(),
    ].join("\n");
    expect(solver).not.toContain("-canary");
    expect(solver).not.toContain(".git/");
    expect(solver).not.toContain(seed.provenance[0]?.fixSha ?? "");
    const extracted = join(root, "extracted");
    await mkdir(extracted);
    await extractRegularArchive(repo, extracted);
    expect((await readdir(extracted)).sort()).toEqual([...snapshot.files.keys()].sort());
    for (const [name, body] of snapshot.files)
      expect(await readFile(join(extracted, name))).toEqual(Buffer.from(body));
    const tests = join(task.directory, "tests");
    expect(JSON.parse(await readFile(join(tests, "bugs.json"), "utf8"))).toEqual(seed.bugs);
    expect(await readFile(join(tests, "review.diff"), "utf8")).toBe(snapshot.diff);
    // Only execute our own verifier, in its private directory. Stub the judge transport in process.
    await mkdir(join(root, "logs/artifacts"), { recursive: true });
    await mkdir(join(root, "logs/verifier"));
    const verify = (await readFile(join(tests, "verify.mjs"), "utf8"))
      .replaceAll("'/tests/", "'./")
      .replaceAll("'/logs/", `'${root}/logs/`);
    await writeFile(
      join(tests, "offline.mjs"),
      `globalThis.fetch=async()=>({ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({decisions:[{finding:0,verdict:'hit',bugId:'private-canary',span:'0m',reason:'same defect'}]})}}]})});\n${verify}`,
    );
    for (const [raw, expected] of [
      ["bad json", "0"],
      [
        JSON.stringify({
          findings: [
            {
              path: "price.ts",
              line: 1,
              mechanism: "missing fee",
              impact: "NaN",
              evidence: "price + fee",
            },
          ],
        }),
        "1",
      ],
    ] as const) {
      await writeFile(join(root, "logs/artifacts/review.json"), raw);
      execFileSync("node", ["offline.mjs"], {
        cwd: tests,
        env: { PATH: process.env.PATH, OPENAI_BASE_URL: "https://offline.invalid/v1" },
      });
      expect(await readFile(join(root, "logs/verifier/reward.txt"), "utf8")).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("all eight iterative read, list, search and error responses exclude history and grader canaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-tools-"));
  try {
    const { seed, localRepo } = await fixture(root);
    const snapshot = await materializeReviewSnapshot(seed, { localRepo });
    const calls = [
      { tool: "list" },
      { tool: "search", query: "price" },
      { tool: "read", path: "price.ts" },
      { tool: "read", path: "alias" },
      { tool: "read", path: ".git/config" },
      { tool: "read", path: "../tests/bugs.json" },
      { tool: "read", path: "later" },
      { tool: "search", query: "missing fee" },
      { findings: [] },
    ];
    const prompts: string[] = [];
    const result = await runReview({
      seed,
      snapshot,
      context: "agent-plus",
      reviewer: async (prompt) => {
        prompts.push(prompt);
        return { costUsd: null, text: JSON.stringify(calls.shift()) };
      },
      judge: async () => {
        throw new Error("unexpected judge");
      },
    });
    expect(result.valid).toBe(true);
    expect(prompts).toHaveLength(9);
    const log = prompts.join("\n");
    expect(log).not.toContain("-canary");
    expect(log).not.toContain(seed.provenance[0]?.fixSha ?? "");
    const last = prompts.at(-1) ?? "";
    expect(last).toContain("1: return price + fee");
    expect(last).toContain("1: price.ts");
    expect(last).toContain("No matches.");
    expect(last.match(/Not a text file/g)).toHaveLength(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.env.REVIEW_DOCKER_TEST !== "1")(
  "Terminus uses only host inference; Docker review container has loopback only",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "review-docker-"));
    const original = globalThis.fetch;
    try {
      const { seed, localRepo } = await fixture(root);
      const snapshot = await materializeReviewSnapshot(seed, { localRepo });
      const task = await roundtrip(root, await buildReviewDataset(seed, snapshot));
      const prompts: string[] = [];
      globalThis.fetch = (async (_url, init) => {
        prompts.push(String(init?.body));
        const cmd = `test "$(ls /sys/class/net)" = lo && test ! -e /app/.git && test ! -e /tests && test -z "$OPENAI_API_KEY" && grep -F 'price + fee' /review.diff && grep -F 'price + fee' /app/price.ts && echo '{"findings":[]}' > /logs/artifacts/review.json && echo isolation-ok`;
        const answer = {
          analysis: "fixture",
          commands: prompts.length === 1 ? [{ keystrokes: cmd }] : [],
          task_complete: prompts.length > 1,
        };
        return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
      }) as typeof fetch;
      const { trialDir, result } = await runNativeTrial({
        taskPath: task.directory,
        jobsPath: join(root, "jobs"),
        jobName: "review",
        environment: "docker",
        agent: "terminus-2",
        model: "openai/fixture",
        extraAllowedHosts: ["gateway.invalid"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          OPENAI_API_KEY: "dummy",
          OPENAI_BASE_URL: "https://gateway.invalid",
        },
      });
      expect(result.exception_info).toBeNull();
      expect(result.verifier_result).toEqual({ rewards: { reward: 0 } });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("isolation-ok");
      expect(prompts.join("")).not.toContain("-canary");
      expect((await readFile(join(trialDir, "artifacts/review.json"), "utf8")).trim()).toBe(
        '{"findings":[]}',
      );
    } finally {
      globalThis.fetch = original;
      await rm(root, { recursive: true, force: true });
    }
  },
  120000,
);

test("scoped blob access isolates duplicate content, does not follow links and closes on error", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-spool-"));
  try {
    const { seed, localRepo } = await fixture(root);
    let late: () => Buffer | undefined = () => undefined;
    await expect(
      withReviewSnapshot(seed, { localRepo }, async ({ files }) => {
        late = () => files.get("price.ts");
        expect(files.get("alias")?.toString()).toBe("price.ts");
        expect(files.has("later")).toBe(false);
        expect(files.get("../review.blobs")).toBeUndefined();
        files.get("price.ts")?.fill(0);
        expect(late()?.toString()).toBe("return price + fee\n");
        throw new Error("cancelled");
      }),
    ).rejects.toThrow("cancelled");
    expect(late).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
