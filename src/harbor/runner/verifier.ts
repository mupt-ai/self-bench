import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../lib/util.js";
import type { TaskEnvironment } from "../sandboxes/types.js";
import type { ParsedTask } from "../tasks/task-config.js";
import { resolveVerifierEnv } from "../tasks/task-config.js";
import { handOverAppScript } from "./verifier-ownership.js";

export class VerifierTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifierTimeoutError";
  }
}

class VerifierRewardError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VerifierRewardError";
  }
}

/** A judge window the verifier opens around its test run (see RunVerifierOptions). */
export type JudgeWindow = { open(): Promise<void>; close(): Promise<void> };

export interface RunVerifierOptions {
  readonly env: TaskEnvironment;
  readonly task: ParsedTask;
  readonly verifierDir: string;
  readonly verifierEnvEntries?: readonly string[];
  readonly skipTestsUpload?: boolean;
  readonly artifactsDir?: string;
  readonly signal?: AbortSignal;
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /**
   * Brackets the test run: a private judge subscription may be called only inside it. Opening
   * throws to refuse the run; the close always runs after it.
   */
  readonly judgeWindow?: JudgeWindow;
}

/**
 * Setup runs as root, so Corepack keeps the pnpm or Yarn it installs in root's cache. The tests run
 * as `verifier`, for whom Corepack would download it again, and fail every test if it can't.
 */
const SHARE_PACKAGE_MANAGERS = [
  "from=/root/.cache/node/corepack; to=/home/verifier/.cache/node/corepack;",
  'if [ -d "$from" ] && [ -d /home/verifier ] && [ ! -e "$to" ]; then',
  '  mkdir -p "$(dirname "$to")" && cp -R "$from" "$to" && chown -R verifier /home/verifier/.cache;',
  "fi",
].join("\n");

/**
 * Runs the tests, copying their output to log files as it streams. Services the tests start, such as
 * Postgres, can outlive them and hold their output open, so once the tests exit, the copying gets a
 * few seconds to finish and is then stopped. Waiting for it would last until the time limit.
 */
const RUN_TESTS = [
  "logs=/logs/verifier; pipes=$(mktemp -d);",
  'mkdir -p "$logs"; mkfifo "$pipes/out" "$pipes/err";',
  'tee "$logs/test-stdout.txt" < "$pipes/out" & out=$!;',
  'tee "$logs/test-stderr.txt" < "$pipes/err" >&2 & err=$!;',
  'bash /tests/test.sh > "$pipes/out" 2> "$pipes/err"; code=$?;',
  'for _ in $(seq 50); do kill -0 "$out" 2>/dev/null || kill -0 "$err" 2>/dev/null || break; sleep 0.1; done;',
  'kill "$out" "$err" 2>/dev/null; rm -rf "$pipes"; exit "$code"',
].join("\n");

/**
 * Runs a task's `/tests/test.sh` inside `env`, downloads `/logs/verifier` into `verifierDir`,
 * and parses finite numeric rewards from `reward.json` or `reward.txt`.
 */
export async function runVerifier(options: RunVerifierOptions): Promise<Record<string, number>> {
  const { env, task, verifierDir, signal, onOutput } = options;
  await mkdir(verifierDir, { recursive: true });

  if (options.artifactsDir) {
    const hasArtifacts = await access(options.artifactsDir).then(
      () => true,
      () => false,
    );
    if (hasArtifacts) {
      await env.uploadDir(options.artifactsDir, "/logs/artifacts");
      // Generated verifier images read these two collected files at their original
      // paths; tasks from before agent-base collect only the patch. Never replay arbitrary artifact
      // paths into the verifier filesystem.
      const inputs = ["agent.patch", "agent-base"].filter((name) =>
        task.artifactPaths.includes(`/opt/selfbench/${name}`),
      );
      if (inputs.length > 0) {
        await env.exec("mkdir -p /opt/selfbench", { user: "root" });
        for (const name of inputs) {
          const path = join(options.artifactsDir, "opt", "selfbench", name);
          // Older solver archives may be incomplete. Let the verifier report a missing input.
          const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
          });
          if (bytes !== undefined) await env.writeFile(`/opt/selfbench/${name}`, bytes);
        }
      }
    }
  }

  if (!options.skipTestsUpload) {
    const testsDir = join(task.directory, "tests");
    const hasTests = await access(testsDir).then(
      () => true,
      () => false,
    );
    if (!hasTests) throw new Error(`No tests directory found in ${task.directory}`);
    await env.uploadDir(testsDir, "/tests");
  }

  const resolvedEnv = resolveVerifierEnv(task.verifierEnvConfig, options.verifierEnvEntries);
  const timeoutMs = Math.max(1000, task.verifierTimeoutSec * 1000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  await env.exec("mkdir -p /logs/verifier && chmod +x /tests/test.sh 2>/dev/null || true", {
    user: "root",
  });
  // In a sandbox shared with the agent, root's cache could be the agent's own.
  if (task.verifierMode === "separate") await env.exec(SHARE_PACKAGE_MANAGERS, { user: "root" });
  await env.exec(handOverAppScript(), { user: "root" });

  await options.judgeWindow?.open();
  try {
    const res = await env.exec(RUN_TESTS, {
      env: resolvedEnv,
      timeoutMs,
      ...(task.verifierUser ? { user: task.verifierUser } : {}),
      signal: combinedSignal,
      ...(onOutput ? { onOutput } : {}),
    });
    // Ensure stdout/stderr logs exist even if shell process substitution didn't flush.
    if (res.stdout) {
      await writeFile(join(verifierDir, "test-stdout.txt"), res.stdout).catch(() => undefined);
    }
    if (res.stderr) {
      await writeFile(join(verifierDir, "test-stderr.txt"), res.stderr).catch(() => undefined);
    }
  } catch (error) {
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new VerifierTimeoutError(
        `Verifier execution timed out after ${task.verifierTimeoutSec} seconds`,
      );
    }
    throw error;
  } finally {
    await options.judgeWindow?.close();
  }

  await env.downloadDir("/logs/verifier", verifierDir);
  return await parseVerifierRewards(verifierDir);
}

/** Parses `/logs/verifier/reward.json` (preferred) or `reward.txt` with strict finite-number checks. */
export async function parseVerifierRewards(verifierDir: string): Promise<Record<string, number>> {
  const jsonPath = join(verifierDir, "reward.json");
  const textPath = join(verifierDir, "reward.txt");

  const hasJson = await access(jsonPath).then(
    () => true,
    () => false,
  );
  if (hasJson) {
    const raw = (await readFile(jsonPath, "utf8")).trim();
    if (!raw) throw new VerifierRewardError(`Reward file is empty at ${jsonPath}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new VerifierRewardError(`Failed to parse rewards from JSON file ${jsonPath}`, {
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new VerifierRewardError(`Reward JSON must be an object at ${jsonPath}`);
    }
    const rewards: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new VerifierRewardError(`Non-numeric or non-finite reward for ${key} in ${jsonPath}`);
      }
      rewards[key] = value;
    }
    return rewards;
  }

  const hasText = await access(textPath).then(
    () => true,
    () => false,
  );
  if (hasText) {
    const raw = (await readFile(textPath, "utf8")).trim();
    if (!raw) throw new VerifierRewardError(`Reward file is empty at ${textPath}`);
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new VerifierRewardError(`Failed to parse reward ${raw} from ${textPath}`);
    }
    return { reward: value };
  }

  throw new VerifierRewardError(`No reward file found at ${textPath} or ${jsonPath}`);
}
