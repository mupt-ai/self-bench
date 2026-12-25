import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { createGzip } from "node:zlib";
import { stringify } from "smol-toml";
import { pack } from "tar-stream";
import { TASK_LIMITS } from "../../contracts/task.js";
import { HARBOR_SCHEMA_VERSION } from "../../generation/task/constants.js";
import { gradingSource, REVIEW_PROMPT, type ReviewBug } from "../grading/index.js";
import type { ReviewSnapshot } from "./index.js";

const instruction = `Read the proposed patch at /review.diff and its resulting tree at /app. Do not run repository code or change the checkout. Write your review to /logs/artifacts/review.json. The following response format applies to that file, not the terminal interaction protocol.

${REVIEW_PROMPT}`;

// Only tests/ is sent to the separate verifier. No solver files are imported as code.
const verify = `import {readFile, writeFile, lstat} from 'node:fs/promises';
import {gradeReview} from './grading.mjs';
const input='/logs/artifacts/review.json';
const stats=await lstat(input).catch(e=>{if(e.code!=='ENOENT')throw e});
const raw=stats?.isFile() && stats.size<=1024*1024 ? await readFile(input,'utf8') : '';
const bugs=JSON.parse(await readFile('/tests/bugs.json','utf8'));
const diff=await readFile('/tests/review.diff','utf8');
async function judge(prompt){
  const {OPENAI_BASE_URL,OPENAI_API_KEY,JUDGE_MODEL}=process.env;
  const response=await fetch(OPENAI_BASE_URL.replace(/\\/$/,'')+'/chat/completions',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(240000),
    headers:{Authorization:'Bearer '+OPENAI_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({model:JUDGE_MODEL,messages:[{role:'user',content:prompt}]})
  });
  if(!response.ok)throw new Error('Review judge failed: '+response.status);
  return (await response.json()).choices[0].message.content;
}
const result=await gradeReview({bugs,raw,diff,judge,costUsd:null,latencyMs:0});
await writeFile('/logs/verifier/reward.txt',String(result.recall));
`;

function config(name: string, judgeModel: string) {
  if (!/^[\w./:-]+$/.test(judgeModel)) throw new Error("Invalid review judge model");
  const limits = {
    build_timeout_sec: TASK_LIMITS.buildSeconds,
    cpus: TASK_LIMITS.cpus,
    memory_mb: TASK_LIMITS.memoryMb,
    storage_mb: TASK_LIMITS.storageMb,
  };
  return stringify({
    schema_version: HARBOR_SCHEMA_VERSION,
    task: {
      name,
      version: "1.0.0",
      description: "Review a proposed code change.",
      keywords: ["software-engineering", "code-review", "private-swe", "selfbench"],
    },
    // Nothing here names the repository or its commits: a reviewer must not be able to look up the fix.
    metadata: { selfbench_task_id: name.slice(name.indexOf("/") + 1), source: "code_review" },
    agent: { user: "root", timeout_sec: TASK_LIMITS.agentSeconds, network_mode: "no-network" },
    environment: { ...limits, network_mode: "no-network" },
    verifier: {
      timeout_sec: TASK_LIMITS.testsSeconds,
      user: "root",
      environment_mode: "separate",
      network_mode: "public",
      environment: { ...limits, network_mode: "public" },
      env: {
        JUDGE_MODEL: judgeModel,
        OPENAI_API_KEY: `\${OPENAI_API_KEY}`,
        OPENAI_BASE_URL: `\${OPENAI_BASE_URL}`,
      },
    },
  });
}

export async function archive(entries: Iterable<[string, string | Buffer, number?]>) {
  const tar = pack();
  const output = buffer(tar.pipe(createGzip()));
  // Do not queue the entire uncompressed tree behind a slow compressor.
  try {
    for (const [name, body, mode = 0o644] of entries) {
      await new Promise<void>((resolve, reject) =>
        tar.entry({ name, mode, mtime: new Date(0) }, body, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    }
  } catch (error) {
    tar.destroy();
    tar.finalize();
    throw error;
  }
  tar.finalize();
  return output;
}

export function* tree({ files, modes }: ReviewSnapshot): Generator<[string, Buffer, number]> {
  for (const [name, bytes] of files) {
    if (/[\p{Cc}\\]/u.test(name) || name.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p)))
      throw new Error("Unsafe review path");
    // Preserve symlink blob bytes, never create links into other image paths.
    yield [name, bytes, modes.get(name) === "100755" ? 0o755 : 0o644];
  }
}

/** Private dataset for SelfBench's standard Harbor import. Never expose the outer archive to solvers. */
async function reviewEntries(
  seed: ReviewSnapshot["point"] & { bugs: ReviewBug[] },
  snapshot: ReviewSnapshot,
  judgeModel = "gpt-4.1-mini",
): Promise<[string, string | Buffer, number?][]> {
  const { repository, baseSha, headSha } = snapshot.point;
  if (
    seed.repository !== repository ||
    seed.baseSha !== baseSha ||
    seed.headSha !== headSha ||
    !seed.bugs.length
  )
    throw new Error("Expected matching review point and rubric");
  const slug = `review-${createHash("sha256")
    .update(JSON.stringify([repository, baseSha, headSha]))
    .digest("hex")
    .slice(0, 24)}`;
  const name = `selfbench/${slug}`;
  return [
    ["dataset.toml", stringify({ dataset: { name }, tasks: [{ name }] })],
    [`${slug}/task.toml`, config(name, judgeModel)],
    [`${slug}/instruction.md`, instruction],
    [
      `${slug}/environment/Dockerfile`,
      "FROM node:22-bookworm-slim\nWORKDIR /app\nRUN mkdir -p /logs/artifacts /logs/agent\nCOPY review.diff /review.diff\nADD repo.tar.gz /app/\n",
    ],
    [`${slug}/environment/review.diff`, snapshot.diff],
    [`${slug}/environment/repo.tar.gz`, await archive(tree(snapshot))],
    [`${slug}/tests/Dockerfile`, "FROM node:22-bookworm-slim\nWORKDIR /tests\nCOPY . /tests/\n"],
    [`${slug}/tests/test.sh`, "#!/bin/bash\nexec node /tests/verify.mjs\n", 0o755],
    [`${slug}/tests/verify.mjs`, verify],
    [`${slug}/tests/grading.mjs`, gradingSource()],
    [`${slug}/tests/bugs.json`, JSON.stringify(seed.bugs)],
    [`${slug}/tests/review.diff`, snapshot.diff],
  ];
}

export async function buildReviewDataset(...args: Parameters<typeof reviewEntries>) {
  return archive(await reviewEntries(...args));
}

/** Task-relative files for the authenticated viewer. Never return the repository archive. */
export async function reviewTaskFiles(...args: Parameters<typeof reviewEntries>) {
  const entries = await reviewEntries(...args);
  return entries
    .filter(([name]) => name.includes("/"))
    .map(([name, body]) => ({
      path: name.slice(name.indexOf("/") + 1),
      sizeBytes: Buffer.byteLength(body),
      ...(typeof body === "string" ? { text: body } : {}),
    }));
}
