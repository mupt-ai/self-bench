import { expect, setSystemTime, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { evaluationPrefix, getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { IMPORT_LIMITS, importTrialOutput } from "../src/evaluation/trials/import-output.js";
import { taskToml } from "../src/generation/task/render.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

const separateToml = taskToml({
  taskId: "decoupled-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 42,
});
const FEEDBACK = "## Feedback\nThe agent fixed the bug but skipped the tests.\n";
const body = (files: Record<string, string> = { "app/feedback.md": FEEDBACK }) => ({
  files,
  source: "rebuilt from transcript",
});

/** A finished trial that never saved its agent's output. */
async function finishedFixture(status: "completed" | "failed" = "completed") {
  const fixture = await runnerFixture(separateToml);
  await updateEvaluation(fixture.store, fixture.input, fixture.input.id, (run) => {
    for (const trial of run.trials) trial.status = status;
  });
  return fixture;
}

/** The imported archives stored for the run. */
const importedKeys = async (
  store: { list(prefix: string): Promise<{ key: string }[]> },
  input: Parameters<typeof evaluationPrefix>[0] & { id: string },
) =>
  (await store.list(`${evaluationPrefix(input, input.id)}solver`)).filter((entry) =>
    entry.key.includes("/solver/0.imported-"),
  );

const refused = async (promise: Promise<unknown>, status: number, message: string | RegExp) => {
  const error = await promise.then(
    () => undefined,
    (thrown: { status?: number; message: string }) => thrown,
  );
  expect(error?.status).toBe(status);
  expect(error?.message).toMatch(message);
};

test("imported output is saved as a solver archive that a re-grade reads, and marks the trial", async () => {
  const { store, input, vault } = await finishedFixture("failed");
  const saved = await importTrialOutput(store, input, input.id, 0, body(), "avyay");
  expect(saved.outcome).toBe("imported");
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.solverArchiveKey).toContain("/solver/0.imported-");
  expect(trial?.importedOutput).toMatchObject({
    by: "avyay",
    source: "rebuilt from transcript",
    files: ["app/feedback.md"],
  });
  expect(trial?.importedOutput?.sha256).toHaveLength(64);

  let seen = "";
  const fake = createFakeTaskEnv({
    onStart: (opts, files) => {
      if (opts.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
    onExec: async (cmd, _opts, _files, record) => {
      const upload = record.uploads.find((entry) => entry.remoteDir === "/logs/artifacts");
      if (cmd.includes("/tests/test.sh") && upload)
        seen = await readFile(join(upload.localDir, "app", "feedback.md"), "utf8");
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  // The model credential is gone: grading never calls the model.
  await vault.credentials.remove(1, input.credentials?.modelCredentialId ?? "");
  await gradeTrial(store, input, 0, {
    env: {},
    vault,
    gateway: testGateway(),
    taskEnvFactory: fake.factory,
  });
  const graded = (await getEvaluation(store, input, input.id))?.trials[0];
  // Only the verifier ran, and it found the text where the agent's own feedback would be.
  expect(fake.starts).toHaveLength(1);
  expect(seen).toBe(FEEDBACK);
  expect(graded?.rewards).toEqual({ reward: 1 });
  expect(graded?.status).toBe("completed");
  expect(graded?.importedOutput).toEqual(trial?.importedOutput);
});

test("importing the same files again changes nothing, and different ones are refused", async () => {
  const { store, input } = await finishedFixture();
  const first = await importTrialOutput(store, input, input.id, 0, body(), "avyay");
  // A later second, which the second archive is packed with.
  setSystemTime(new Date(Date.now() + 5000));
  const again = await importTrialOutput(
    store,
    input,
    input.id,
    0,
    { ...body(), source: "another label" },
    "someone-else",
  );
  setSystemTime();
  expect(again.outcome).toBe("unchanged");
  expect(again.importedOutput).toEqual(first.importedOutput);
  await refused(
    importTrialOutput(store, input, input.id, 0, body({ "app/feedback.md": "other" }), "avyay"),
    409,
    "different imported output",
  );
  const key = (await getEvaluation(store, input, input.id))?.trials[0]?.solverArchiveKey ?? "";
  expect((await importedKeys(store, input)).map((entry) => entry.key)).toEqual([key]);
  expect(await store.getByKey(key)).toBeDefined();
});

test("two different imports at once keep one, whole, and remove the other's archive", async () => {
  const { store, input } = await finishedFixture();
  const results = await Promise.allSettled(
    ["one", "two"].map((text) =>
      importTrialOutput(store, input, input.id, 0, body({ "app/feedback.md": text }), "avyay"),
    ),
  );
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await importedKeys(store, input)).toHaveLength(1);
});

test("a trial's own agent output is never replaced, and only finished trials take imports", async () => {
  const { store, input } = await finishedFixture();
  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) run.trials[0].solverArchiveKey = "evaluations/1/solver/0.tar.gz";
  });
  await refused(
    importTrialOutput(store, input, input.id, 0, body(), "avyay"),
    409,
    "already has saved agent output",
  );
  expect(await importedKeys(store, input)).toHaveLength(0);

  for (const status of ["queued", "running"] as const) {
    await updateEvaluation(store, input, input.id, (run) => {
      const trial = run.trials[0];
      if (!trial) return;
      delete trial.solverArchiveKey;
      trial.status = status;
    });
    await refused(importTrialOutput(store, input, input.id, 0, body(), "avyay"), 409, "finish");
  }
  await refused(importTrialOutput(store, input, input.id, 9, body(), "avyay"), 404, "Trial");
  await updateEvaluation(store, input, input.id, (run) => {
    run.deletedAt = new Date().toISOString();
  });
  await refused(importTrialOutput(store, input, input.id, 0, body(), "avyay"), 404, "Evaluation");
});

test("paths that leave artifacts, and files over the limits, are refused before anything is saved", async () => {
  const { store, input } = await finishedFixture();
  const attempt = (files: Record<string, string>) =>
    importTrialOutput(store, input, input.id, 0, body(files), "avyay");
  for (const name of ["../x", "a/../../x", "/etc/passwd", "a//b", "./a", "a/.", "a\\b", "a\0b", ""])
    await refused(attempt({ [name]: "x" }), 400, /Not a relative file path/);
  await refused(attempt({}), 400, "at least one");
  await refused(
    attempt(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, "x"]))),
    400,
    "at most 16",
  );
  await refused(attempt({ big: "x".repeat(IMPORT_LIMITS.fileBytes + 1) }), 400, "over 256 KiB");
  await refused(
    attempt(
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`f${i}`, "x".repeat(IMPORT_LIMITS.fileBytes)]),
      ),
    ),
    400,
    "over 1024 KiB in all",
  );
  await refused(attempt({ a: "x", "a/b": "y" }), 400, "both a file and a folder");
  expect(
    (await getEvaluation(store, input, input.id))?.trials[0]?.solverArchiveKey,
  ).toBeUndefined();
  expect(await importedKeys(store, input)).toHaveLength(0);
});

test("purging a run deletes imported output and its marker with the trial's other files", async () => {
  const { store, input } = await finishedFixture();
  await updateEvaluation(store, input, input.id, (run) => {
    run.status = "completed";
  });
  await importTrialOutput(store, input, input.id, 0, body(), "avyay");
  expect(await importedKeys(store, input)).toHaveLength(1);
  const { requireEvaluations } = await import("../src/evaluation/store.js");
  expect(await requireEvaluations(store).purgeTrials(input, input.id, [0], true)).toEqual([0]);
  expect(await importedKeys(store, input)).toHaveLength(0);
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(trial?.solverArchiveKey).toBeUndefined();
  expect(trial?.importedOutput).toBeUndefined();
});

test("an archive a purge swept while the import waited is saved again", async () => {
  const { store, input } = await finishedFixture();
  const put = store.put.bind(store);
  let swept = false;
  store.put = async (key, value, contentType) => {
    const saved = await put(key, value, contentType);
    if (!swept && key.includes(".imported-")) {
      swept = true;
      await store.delete(key);
    }
    return saved;
  };
  await importTrialOutput(store, input, input.id, 0, body(), "avyay");
  const key = (await getEvaluation(store, input, input.id))?.trials[0]?.solverArchiveKey ?? "";
  expect(swept).toBe(true);
  expect(await store.getByKey(key)).toBeDefined();
});
