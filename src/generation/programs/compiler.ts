#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractRegularArchive } from "../../lib/archive.js";
import { errorMessage } from "../../lib/util.js";
import { GATE_TASK_FILE, SNAPSHOT_FILE } from "../../sandbox/gate-bundle.js";
import { compileSubmission, type SubmissionCompileResult } from "../task/submission-compiler.js";

// Trusted compile of one submission (the author's files in a tarball): the static check, base
// image pins, then the rendered Harbor task. Writes /work/result.json {compileErrors,
// auditBlockers, fingerprints} and /work/compiled.tar.gz + /work/gate-task.tar.gz (plus
// /work/repo.tar.gz when not reusing an existing snapshot). When the compiler itself cannot run
// (the clone fails or a registry is down) it writes nothing and exits 1, so the attempt is retried.
const work = process.env.SELFBENCH_COMPILER_WORK ?? "/work";
const submission = join(work, "submission");
const input = JSON.parse(await readFile(join(work, "input.json"), "utf8"));
await mkdir(submission, { recursive: true });
const unpackError = await extractRegularArchive(join(work, "source-task.tar.gz"), submission).then(
  () => undefined,
  (error) => `the submission bundle could not be unpacked: ${errorMessage(error)}`,
);
const existingSnapshotPath =
  typeof input.existingSnapshotPath === "string" ? input.existingSnapshotPath : undefined;
const compiledPath = join(work, "compiled.tar.gz");
const result: SubmissionCompileResult = unpackError
  ? { compileErrors: [unpackError], auditBlockers: [] }
  : await compileSubmission({
      repositoryUrl: input.repositoryUrl,
      directory: submission,
      taskId: input.taskId,
      candidate: input.candidate,
      ...(existingSnapshotPath ? { existingSnapshotPath } : {}),
      outputs: {
        bundle: compiledPath,
        gate: join(work, GATE_TASK_FILE),
        ...(!existingSnapshotPath ? { snapshot: join(work, SNAPSHOT_FILE) } : {}),
      },
      ...(process.env.GH_TOKEN ? { token: process.env.GH_TOKEN } : {}),
    });
if (result.compileErrors.length > 0) await writeFile(compiledPath, new Uint8Array());
await writeFile(
  join(work, "result.json"),
  JSON.stringify({
    compileErrors: result.compileErrors,
    auditBlockers: result.auditBlockers,
    ...(result.fingerprints ? { fingerprints: result.fingerprints } : {}),
  }),
);
