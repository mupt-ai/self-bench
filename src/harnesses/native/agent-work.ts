import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, posix, resolve, sep } from "node:path";
import type { TaskEnvironment } from "../../sandbox/task-env/index.js";
import type { ParsedTask } from "./task-config.js";

const AGENT_PATCH = "/opt/selfbench/agent.patch";
const verifierInputs = [AGENT_PATCH, "/opt/selfbench/agent-base"];

function safeArtifactRelPath(remotePath: string): string | undefined {
  const normalized = remotePath.replace(/\\/g, "/");
  if (normalized.includes("\0")) return undefined;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) return undefined;
  return segments.join("/");
}

export async function collectArtifacts(
  env: TaskEnvironment,
  artifactPaths: readonly string[],
  localArtifactsDir: string,
): Promise<Set<string>> {
  const saved = new Set<string>();
  const baseDir = resolve(localArtifactsDir);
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
    // Some drivers return undefined for transport errors as well as absent files.
    // Retry only the read: a task's collect command need not be idempotent.
    const required = verifierInputs.includes(remotePath);
    let bytes = await env.readFile(remotePath).catch(() => undefined);
    if (required && bytes === undefined)
      bytes = await env.readFile(remotePath).catch(() => undefined);
    if (bytes !== undefined) {
      await mkdir(join(localTarget, ".."), { recursive: true });
      await writeFile(localTarget, bytes);
      saved.add(remotePath);
      manifest.push({ path: remotePath, host_path: rel });
    } else if (!required) {
      await env.downloadDir(remotePath, localTarget).catch(() => undefined);
      const children = await readdir(localTarget).catch(() => []);
      if (children.length > 0) manifest.push({ path: remotePath, host_path: posix.normalize(rel) });
    }
  }
  await writeFile(join(baseDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return saved;
}

/** Return a collection error instead of grading an incomplete solver archive. */
export async function saveAgentWork(
  env: TaskEnvironment,
  task: ParsedTask,
  options: {
    readonly collect: ParsedTask["verifierCollect"];
    readonly agentDir: string;
    readonly artifactsDir: string;
    readonly signal?: AbortSignal;
    readonly onLog: (message: string) => void;
  },
): Promise<string | undefined> {
  let rejected = false;
  let interrupted = false;
  for (const collect of options.collect) {
    const result = await env
      .exec(collect.command, {
        ...(collect.user ? { user: collect.user } : {}),
        timeoutMs: collect.timeoutSec * 1000,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      .catch(() => undefined);
    if (!result) {
      interrupted = true;
      options.onLog("Artifact collection command did not return an exit status");
    } else if (result.exitCode !== 0) {
      // Docker reports a command deadline as 124 rather than throwing.
      if (result.exitCode === 124) interrupted = true;
      else rejected = true;
      options.onLog(`Artifact collection command exited with status ${result.exitCode}`);
    }
  }
  await env.downloadDir("/logs/agent", options.agentDir).catch(() => undefined);
  const saved = await collectArtifacts(env, task.artifactPaths, options.artifactsDir).catch(
    () => undefined,
  );
  if (!task.artifactPaths.includes(AGENT_PATCH)) return;
  const missing = verifierInputs.find(
    (path) => task.artifactPaths.includes(path) && !saved?.has(path),
  );
  // The collector can be interrupted mid-write, leaving a truncated patch.
  if (!missing) return interrupted ? "Solver output collection was interrupted" : undefined;
  options.onLog(`Missing required solver output: ${missing}`);
  const alive = await env.exec("true", { timeoutMs: 60_000 }).then(
    (result) => result.exitCode === 0,
    () => false,
  );
  if (!alive) return "The sandbox stopped answering before the agent's changes were saved";
  // Git can reject an agent-damaged repository. Preserve that scored failure, but
  // a successful liveness probe cannot prove a transfer or command succeeded.
  if (rejected && !interrupted && saved) return;
  return `Solver output missing: ${missing} was not saved (${interrupted ? "collect command interrupted" : "artifact transfer failed"})`;
}
