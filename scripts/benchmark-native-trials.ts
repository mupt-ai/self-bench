/** docker pull ubuntu:24.04; for n in 10 25 50 100; do node --import tsx scripts/benchmark-native-trials.ts $n; done
 * Append `16 --mixed` to replace 1 MiB of each 16 MiB zero-filled output with random bytes.
 * Run each size in a fresh process for independent high-water marks. No model or provider credentials.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeTrial } from "../src/harnesses/native/trial-runner.js";
import { defaultTaskEnvFactory, type TaskEnvFactory } from "../src/sandbox/task-env/index.js";

const count = Number(process.argv[2]);
const mib = Number(process.argv[3] ?? 16);
if (
  !Number.isInteger(count) ||
  count < 1 ||
  count > 100 ||
  !Number.isInteger(mib) ||
  mib < 1 ||
  mib > 32
)
  throw new Error("Expected 1–100 trials and 1–32 MiB per output");
const mixed = process.argv.includes("--mixed");
const root = await mkdtemp(join(tmpdir(), "sb-load-"));
const taskPath = join(root, "task");
const start = performance.now();
let last = start,
  lag = 0,
  ready = 0,
  releaseAt = 0;
const sample = () => {
  const now = performance.now();
  lag = Math.max(lag, now - last);
  last = now;
};
const timer = setInterval(sample, 5);
let release!: () => void;
const barrier = new Promise<void>((resolve) => {
  release = resolve;
});
let timedOut = false;
const deadline = setTimeout(() => {
  timedOut = true;
  console.error("Missing downloads; releasing barrier");
  release();
}, 180000);
// Hold every compressed verifier download until the slowest sandbox has finished reading it.
const factory: TaskEnvFactory = () => ({
  async start(options) {
    const env = await defaultTaskEnvFactory("docker").start(options);
    const read = env.readFile;
    env.readFile = async (path) => {
      const data = await read(path);
      if (path.includes(".selfbench-down-") && data) {
        if (++ready === count) {
          releaseAt = performance.now();
          release();
        }
        await barrier;
      }
      return data;
    };
    return env;
  },
});
try {
  for (const dir of ["environment", "tests"]) await mkdir(join(taskPath, dir), { recursive: true });
  await writeFile(
    join(taskPath, "task.toml"),
    `version = "1.0"
[task]
name = "sb-native-load"
[agent]
network_mode = "no-network"
[verifier]
network_mode = "no-network"
timeout_sec = 240
[environment]
docker_image = "ubuntu:24.04"
memory_mb = 128
`,
  );
  await writeFile(join(taskPath, "instruction.md"), "No agent work.");
  await writeFile(
    join(taskPath, "tests/test.sh"),
    `#!/bin/bash
set -e
dd if=/dev/zero of=/logs/verifier/output bs=1M count=${mib} status=none
${mixed ? "dd if=/dev/urandom of=/logs/verifier/output bs=1M count=1 conv=notrunc status=none" : ""}
echo 1 > /logs/verifier/reward.txt
`,
  );
  const results = await Promise.allSettled(
    Array.from({ length: count }, async (_, i) => {
      const jobName = `job-${i}`;
      const { result } = await runNativeTrial({
        taskPath,
        jobsPath: root,
        jobName,
        trialName: "load",
        environment: "docker",
        agent: "nop",
        env: process.env,
        taskEnvFactory: factory,
      });
      if (result.exception_info || !result.verifier_result)
        throw new Error(JSON.stringify(result.exception_info));
      if ((await stat(join(root, jobName, "load/verifier/output"))).size !== mib * 1048576)
        throw new Error("Wrong output size");
    }),
  );
  sample();
  const errors = results.filter((r) => r.status === "rejected");
  console.log({
    count,
    mib,
    mixed,
    ready,
    failed: errors.length,
    elapsedMs: Math.round(last - start),
    afterReleaseMs: releaseAt ? Math.round(last - releaseAt) : null,
    peakRSSMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    maxTickMs: Math.round(lag),
  });
  if (timedOut || errors.length || ready !== count || !releaseAt) {
    console.error(errors[0]);
    process.exitCode = 1;
  }
} finally {
  clearTimeout(deadline);
  clearInterval(timer);
  await rm(root, { recursive: true, force: true });
}
