import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { ImportedOutput } from "../../contracts/imported-output.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { evaluationPrefix, getEvaluation, updateEvaluation } from "../store.js";
import { packArchive } from "./solver-archive.js";

/** What one import may carry: files, bytes per file, and bytes in all. */
export const IMPORT_LIMITS = { files: 16, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 };

export const importOutputSchema = z
  .object({
    files: z.record(z.string(), z.string()),
    source: z.string().trim().min(1).max(200),
  })
  .strict();
export type ImportOutputBody = z.infer<typeof importOutputSchema>;

/**
 * A file's place under the trial's `artifacts/`: relative, with no empty, `.` or `..` segment, no
 * backslash, NUL or control character. Undefined when it is not one.
 */
function artifactPath(name: string): string | undefined {
  if (!name || name.length > 200 || name.startsWith("/") || name.includes("\\")) return undefined;
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  const segments = name.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
    ? name
    : undefined;
}

/** The files as sorted `{ path, content }`, or the 400 that says what is wrong with them. */
function checkedFiles(files: Readonly<Record<string, string>>) {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) throw new BadRequestError("Send at least one file");
  if (entries.length > IMPORT_LIMITS.files)
    throw new BadRequestError(`Send at most ${IMPORT_LIMITS.files} files`);
  let total = 0;
  const checked = entries.map(([name, text]) => {
    const path = artifactPath(name);
    if (!path) throw new BadRequestError(`Not a relative file path: ${name.slice(0, 80)}`);
    const content = Buffer.from(text, "utf8");
    if (content.byteLength > IMPORT_LIMITS.fileBytes)
      throw new BadRequestError(`${path} is over ${IMPORT_LIMITS.fileBytes / 1024} KiB`);
    total += content.byteLength;
    return { path, content };
  });
  if (total > IMPORT_LIMITS.totalBytes)
    throw new BadRequestError(`The files are over ${IMPORT_LIMITS.totalBytes / 1024} KiB in all`);
  // A file can't also be a folder: extraction would fail on it.
  const paths = new Set(checked.map((entry) => entry.path));
  for (const { path } of checked) {
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1))
      if (paths.has(path.slice(0, at)))
        throw new BadRequestError(`${path.slice(0, at)} is both a file and a folder`);
  }
  return checked;
}

export interface ImportedTrial {
  /** Whether this call saved the files, or they were already saved as sent. */
  outcome: "imported" | "unchanged";
  importedOutput: ImportedOutput;
}

/** Why `trial` can't take imported files, if it can't: only a finished trial with no files saved. */
function refusal(
  run: { deletedAt?: string; trials: readonly { status: string; solverArchiveKey?: string }[] },
  index: number,
): HttpError | undefined {
  const trial = run.trials[index];
  if (run.deletedAt) return new HttpError(404, "Evaluation not found");
  if (!trial) return new HttpError(404, "Trial not found");
  if (trial.status !== "completed" && trial.status !== "failed")
    return new HttpError(409, "Wait for this trial to finish before importing its output.");
  return undefined;
}

/**
 * Saves `files` as the solver archive of a finished trial that has none, so it can be graded
 * again (gradeTrial): a minimal `result.json` and the files under `artifacts/`, which the verifier
 * finds under `/logs/artifacts` as an agent's own. The trial is marked `importedOutput`, so the
 * archive is never taken for what the agent left. An archive the trial already holds is never
 * replaced; importing the same files again changes nothing. The text is kept as data, never run.
 */
export async function importTrialOutput(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  index: number,
  body: ImportOutputBody,
  by: string,
): Promise<ImportedTrial> {
  const files = checkedFiles(body.files);
  const sha256 = createHash("sha256")
    .update(JSON.stringify(files.map((file) => [file.path, file.content.toString("utf8")])))
    .digest("hex");
  const run = await getEvaluation(store, scope, id, { includeOutput: false });
  const early = run && refusal(run, index);
  if (!run || early) throw early ?? new HttpError(404, "Evaluation not found");

  // Each attempt's own name: archives hold the time they were packed, so the same files packed
  // twice differ, and the store refuses other bytes under a name it has.
  const key = `${evaluationPrefix(scope, id)}solver/${index}.imported-${randomUUID()}.tar.gz`;
  const marker: ImportedOutput = {
    by,
    at: new Date().toISOString(),
    source: body.source,
    sha256,
    files: files.map((file) => file.path),
  };
  const result = {
    selfbench: { importedOutput: true, sha256 },
    verifier_result: null,
    exception_info: null,
  };
  const tar = await packArchive([
    { name: "result.json", content: Buffer.from(JSON.stringify(result, null, 2)) },
    ...files.map((file) => ({ name: `artifacts/${file.path}`, content: file.content })),
  ]);
  const archive = gzipSync(tar);
  await store.put(key, archive, "application/gzip");

  const outcome: { value?: ImportedTrial | HttpError } = {};
  await updateEvaluation(store, scope, id, (latest) => {
    const problem = refusal(latest, index);
    const trial = latest.trials[index];
    if (problem || !trial) {
      outcome.value = problem ?? new HttpError(404, "Trial not found");
      return false;
    }
    if (trial.solverArchiveKey) {
      const same = trial.importedOutput?.sha256 === sha256;
      outcome.value =
        same && trial.importedOutput
          ? { outcome: "unchanged", importedOutput: trial.importedOutput }
          : new HttpError(
              409,
              trial.importedOutput
                ? "This trial already has different imported output."
                : "This trial already has saved agent output.",
            );
      return false;
    }
    trial.solverArchiveKey = key;
    trial.importedOutput = marker;
    outcome.value = { outcome: "imported", importedOutput: marker };
  });
  // Our archive is kept only when the trial now points at it.
  const settled = outcome.value;
  if (!settled || settled instanceof HttpError || settled.outcome !== "imported") {
    const holder = (await getEvaluation(store, scope, id, { includeOutput: false }))?.trials[index];
    if (holder?.solverArchiveKey !== key) await store.delete(key).catch(() => undefined);
  }
  if (!settled) throw new Error("Import did not settle");
  if (settled instanceof HttpError) throw settled;
  // A purge holding the lock before this import took it swept the trial's files, this one too.
  if (settled.outcome === "imported" && !(await store.stat(key)))
    await store.put(key, archive, "application/gzip");
  return settled;
}
