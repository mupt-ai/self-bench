import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { extract, pack } from "tar-stream";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { evaluationPrefix } from "../store.js";
import type { EvaluationRun, EvaluationTrial } from "../types.js";
import { saveTrialArtifacts } from "./artifacts.js";

/** Maximum uncompressed bytes persisted in one trial's solver archive. */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Maximum files archived from a trial's `artifacts/` tree. */
const MAX_ARCHIVE_FILES = 500;
/** Maximum standalone `agent.patch` artifact size exposed directly on the trial record. */
const MAX_PATCH_ARTIFACT_BYTES = 1024 * 1024;
const AGENT_PATCH_PATH = "artifacts/opt/selfbench/agent.patch";

/** Deterministic ArtifactStore key for a trial's persisted solver outputs (`result.json` + `artifacts/**`). */
function solverArchiveKey(scope: EvaluationScope, id: string, index: number): string {
  return `${evaluationPrefix(scope, id)}solver/${index}.tar.gz`;
}

/** Finds the single Harbor trial directory under `<jobs>/solver/` that contains `result.json`. */
async function findSolverTrialDir(jobs: string): Promise<string | undefined> {
  const solverDir = join(jobs, "solver");
  const entries = await readdir(solverDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(solverDir, entry.name);
    const stat = await lstat(join(candidate, "result.json")).catch(() => undefined);
    if (stat?.isFile()) return candidate;
  }
  return undefined;
}

/**
 * Persists a trial's collected Harbor outputs (`result.json` with secrets redacted, plus all files
 * under `artifacts/**` such as `manifest.json`, `agent.patch`, and `agent-base`) as a compressed
 * tar archive so verification can run or re-run independently without repeating solver spend.
 * Never archives `config.json`.
 */
async function saveSolverArchive(
  store: ArtifactStore,
  run: EvaluationRun & EvaluationScope,
  index: number,
  trialDir: string,
  redact: (text: string) => string,
): Promise<{ archiveKey: string; agentPatch?: string }> {
  const entries: Array<{ name: string; content: Buffer }> = [];
  let totalBytes = 0;

  const resultBytes = await readSafeFile(join(trialDir, "result.json"), MAX_ARCHIVE_BYTES);
  if (!resultBytes) throw new Error("Harbor solver trial did not produce result.json");
  const cleanResult = Buffer.from(redact(resultBytes.toString("utf8")), "utf8");
  totalBytes += cleanResult.byteLength;
  entries.push({ name: "result.json", content: cleanResult });

  const artifactsRoot = join(trialDir, "artifacts");
  const artifactsStat = await lstat(artifactsRoot).catch(() => undefined);
  if (artifactsStat?.isDirectory() && !artifactsStat.isSymbolicLink()) {
    await collectFiles(artifactsRoot, "artifacts", entries, {
      remaining: () => MAX_ARCHIVE_BYTES - totalBytes,
      addBytes: (n) => {
        totalBytes += n;
      },
    });
  }

  const tar = await packArchive(entries);
  const archiveKey = solverArchiveKey(run, run.id, index);
  await store.put(archiveKey, gzipSync(tar), "application/gzip");

  const patchEntry = entries.find((entry) => entry.name === AGENT_PATCH_PATH);
  const agentPatch =
    patchEntry && patchEntry.content.byteLength <= MAX_PATCH_ARTIFACT_BYTES
      ? redact(patchEntry.content.toString("utf8"))
      : undefined;

  return { archiveKey, ...(agentPatch !== undefined ? { agentPatch } : {}) };
}

/**
 * Finds Harbor's solver trial directory under `jobs`, persists its archive onto `trial`, and
 * saves `agent.patch` as a standalone trial artifact when present.
 */
export async function persistTrialSolverOutputs(
  store: ArtifactStore,
  run: EvaluationRun & EvaluationScope,
  trial: EvaluationTrial,
  index: number,
  jobs: string,
  redact: (text: string) => string,
): Promise<void> {
  const trialDir = await findSolverTrialDir(jobs);
  if (!trialDir) throw new Error("Harbor did not produce a trial result");
  const archived = await saveSolverArchive(store, run, index, trialDir, redact);
  trial.solverArchiveKey = archived.archiveKey;
  if (archived.agentPatch !== undefined) {
    trial.artifacts.push(
      ...(await saveTrialArtifacts(
        store,
        run,
        index,
        new Map([["agent.patch", archived.agentPatch]]),
      )),
    );
  }
}

/** Restores a persisted solver archive into `targetDir` for `harbor trials regrade`. */
export async function restoreSolverArchive(
  store: ArtifactStore,
  archiveKey: string,
  targetDir: string,
): Promise<void> {
  const compressed = await store.getByKey(archiveKey);
  if (!compressed) throw new Error("Persisted solver artifacts are missing");
  const tar = gunzipSync(compressed, { maxOutputLength: MAX_ARCHIVE_BYTES + 1024 * 1024 });
  await mkdir(targetDir, { recursive: true });

  let totalBytes = 0;
  let fileCount = 0;
  const extractor = extract();
  await new Promise<void>((resolve, reject) => {
    extractor.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_ARCHIVE_BYTES) {
          stream.destroy(new Error("Solver archive exceeds uncompressed size limit"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => {
        if (header.type === "directory") {
          next();
          return;
        }
        if (header.type !== "file") {
          next(new Error(`Solver archive contains unsupported entry type: ${header.type}`));
          return;
        }
        fileCount += 1;
        if (fileCount > MAX_ARCHIVE_FILES + 1) {
          next(new Error("Solver archive exceeds file limit"));
          return;
        }
        const safePath = safeArchiveTarget(targetDir, header.name);
        if (!safePath) {
          next(new Error(`Unsafe path in solver archive: ${header.name}`));
          return;
        }
        mkdir(dirname(safePath), { recursive: true })
          .then(() => writeFile(safePath, Buffer.concat(chunks)))
          .then(() => next(), next);
      });
    });
    extractor.on("finish", resolve);
    extractor.on("error", reject);
    Readable.from(tar).pipe(extractor);
  });
}

function safeArchiveTarget(targetDir: string, name: string): string | undefined {
  if (!name || name.includes("\0") || isAbsolute(name)) return undefined;
  const cleaned = normalize(name).replace(/^(\.\/)+/, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../"))
    return undefined;
  const resolved = join(targetDir, cleaned);
  const rel = relative(targetDir, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return resolved;
}

async function collectFiles(
  directory: string,
  prefix: string,
  entries: Array<{ name: string; content: Buffer }>,
  budget: { remaining: () => number; addBytes: (n: number) => void },
): Promise<void> {
  const children = (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  for (const child of children) {
    const full = join(directory, child.name);
    const stat = await lstat(full).catch(() => undefined);
    if (!stat) continue;
    const name = `${prefix}/${child.name}`;
    if (stat.isSymbolicLink())
      throw new Error(`Solver artifacts contain unsupported symlink: ${name}`);
    if (stat.isDirectory()) {
      await collectFiles(full, name, entries, budget);
    } else if (stat.isFile()) {
      if (entries.length > MAX_ARCHIVE_FILES)
        throw new Error(`Solver artifacts exceed ${MAX_ARCHIVE_FILES} file limit`);
      const content = await readSafeFile(full, budget.remaining(), name);
      if (content === undefined) continue;
      budget.addBytes(content.byteLength);
      entries.push({ name, content });
    }
  }
}

async function readSafeFile(
  path: string,
  limit: number,
  label = path,
): Promise<Buffer | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size > limit) throw new Error(`Solver artifact ${label} exceeds archive size limit`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function packArchive(
  entries: ReadonlyArray<{ name: string; content: Buffer }>,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const packer = pack();
    const chunks: Buffer[] = [];
    packer.on("data", (chunk: Buffer) => chunks.push(chunk));
    packer.on("error", reject);
    packer.on("end", () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      packer.entry(
        // A fixed time, so the same files always pack to the same bytes: the store refuses to put
        // different bytes where an archive already is.
        { name: entry.name, size: entry.content.byteLength, mode: 0o644, mtime: new Date(0) },
        entry.content,
      );
    }
    packer.finalize();
  });
}
