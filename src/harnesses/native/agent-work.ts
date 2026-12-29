import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { sleep } from "../../lib/util.js";
import type { TaskEnvironment } from "../../sandbox/task-env/index.js";
import type { ParsedTask } from "./task-config.js";

const RETRY_WAIT_MS = 1_000;

function isVerifierInput(path: string) {
  return path === "/opt/selfbench/agent.patch" || path === "/opt/selfbench/agent-base";
}

function safeArtifactRelPath(remotePath: string): string | undefined {
  const normalized = remotePath.replace(/\\/g, "/");
  if (normalized.includes("\0")) return undefined;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) return undefined;
  return segments.join("/");
}

/** Return the first required file we could not save. Other artifacts are optional. */
export async function collectArtifacts(
  env: TaskEnvironment,
  artifactPaths: readonly string[],
  localArtifactsDir: string,
): Promise<string | undefined> {
  const baseDir = resolve(localArtifactsDir);
  let missing: string | undefined;
  const manifest: Array<{ path: string; host_path: string }> = [];
  for (const remotePath of artifactPaths) {
    if (remotePath === "/logs/artifacts") {
      await env.downloadDir("/logs/artifacts", baseDir).catch(() => undefined);
      continue;
    }
    const rel = safeArtifactRelPath(remotePath);
    if (!rel) continue;
    const localTarget = resolve(baseDir, rel);
    if (!localTarget.startsWith(`${baseDir}${sep}`)) continue;
    // Retry only the transfer, never the task's collect command. Empty patches are valid.
    const required = isVerifierInput(remotePath);
    let bytes: Buffer | undefined;
    for (let attempt = 1; ; attempt += 1) {
      try {
        bytes = await env.readFile(remotePath);
        // A file that really is missing gets one more look.
        if (bytes !== undefined || !required || attempt > 1) break;
      } catch (error) {
        if (!required) break;
        // A transfer that keeps failing says nothing about whether the agent left the file.
        if (attempt >= 3) throw error;
        await sleep(attempt * RETRY_WAIT_MS);
      }
    }
    if (bytes !== undefined) {
      await mkdir(dirname(localTarget), { recursive: true });
      await writeFile(localTarget, bytes);
    } else if (required) {
      missing ??= remotePath;
      continue;
    } else {
      await env.downloadDir(remotePath, localTarget).catch(() => undefined);
      const children = await readdir(localTarget).catch(() => []);
      if (!children.length) continue;
    }
    manifest.push({ path: remotePath, host_path: rel });
  }
  await writeFile(join(baseDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return missing;
}

/** Return a collection error instead of grading an incomplete solver archive. */
export async function saveAgentWork(
  env: TaskEnvironment,
  paths: readonly string[],
  options: {
    readonly collect: ParsedTask["verifierCollect"];
    readonly agentDir: string;
    readonly artifactsDir: string;
    readonly signal?: AbortSignal;
    readonly onLog: (message: string) => void;
  },
): Promise<string | undefined> {
  const needsPatch = paths.some(isVerifierInput);
  let status: "ok" | "rejected" | "interrupted" = "ok";
  for (const collect of options.collect) {
    const result = await env
      .exec(collect.command, {
        ...(collect.user ? { user: collect.user } : {}),
        timeoutMs: collect.timeoutSec * 1000,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      .catch(() => undefined);
    if (result?.exitCode === 0) continue;
    options.onLog(`Artifact collection failed: ${result?.exitCode ?? "no exit status"}`);
    if (!needsPatch) continue;
    // A timeout (124 on Docker) may leave a truncated patch, even if both files exist.
    if (!result || result.exitCode === 124) {
      status = "interrupted";
      break;
    }
    status = "rejected";
  }
  await env.downloadDir("/logs/agent", options.agentDir).catch(() => undefined);
  if (status === "interrupted") return "Solver output collection was interrupted";
  try {
    const missing = await collectArtifacts(env, paths, options.artifactsDir);
    if (!missing) return;
    if (status === "ok") return `Solver output missing: ${missing} was not saved`;
  } catch {
    return needsPatch ? "Could not save the solver archive" : undefined;
  }

  // A live sandbox can reject Git collection because the agent broke its repo.
  // Only that case should go to grading with a missing patch.
  const probe = await env.exec("true", { timeoutMs: 60_000 }).catch(() => undefined);
  if (probe?.exitCode !== 0)
    return "The sandbox stopped answering before the agent's changes were saved";
}
