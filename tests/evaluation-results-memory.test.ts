import { expect, test } from "bun:test";
import { toEvaluationInsert, toTrialInsert } from "../src/db/evaluation-rows.js";
import { evaluations, tasks, trials } from "../src/db/schema.js";
import { initialEvaluation } from "../src/evaluation/store.js";
import {
  type ModelSummaryRequest,
  readModelSummaries,
  summarizeModels,
} from "../src/evaluation/summaries/model-summary.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { completion, modelReplies } from "./support/model-replies.js";

test("repeated results reads and a summary use no output bytes for a 113-task cohort", async () => {
  const vault = { ...memoryVault(), scopeOrg: async () => 1 };
  const requests: ModelSummaryRequest[] = [];
  const fixture = await evaluationServer(vault, {
    summarize: {
      running: async () => [],
      start: async (request) => {
        requests.push(request);
        return true;
      },
    },
  });
  try {
    const repoId = fixture.repo.id;
    const cohort = Array.from({ length: 113 }, (_, i) => ({
      runId: "synthetic-run",
      taskId: `task-${i}`,
      bundleKey: "tasks/synthetic.tar.gz",
    }));
    await fixture.db.insert(tasks).values(
      cohort.map((task): typeof tasks.$inferInsert => ({
        ...task,
        repoId,
        candidateId: task.taskId,
        difficulty: "medium",
        stage: "accepted",
        pipelineStatus: "accepted",
        reviewDecision: "approve",
      })),
    );
    // 24 x 113 virtual 1 MiB trial outputs (~2.65 GiB). Real metadata rows, but fail on
    // any output read instead of allocating the bytes and risking the test runner's memory.
    const getByKey = fixture.artifacts.getByKey;
    let trialOutputBytesRequested = 0;
    fixture.artifacts.getByKey = async (key) => {
      if (key.startsWith("synthetic-output/")) {
        trialOutputBytesRequested += 1024 * 1024;
        throw new Error("Results and model summaries must not read trial output");
      }
      return getByKey(key);
    };
    for (let i = 0; i < 24; i += 1) {
      const run = initialEvaluation(
        {
          ...evaluationInput(),
          repoId,
          tasks: cohort,
          model: `synthetic-${i}`,
          modelName: `openai/synthetic-${i}`,
          thinking: "high",
          credentials: { modelCredentialId: "key", sandboxCredentialId: "box", provider: "openai" },
        },
        `synthetic-${i}`,
      );
      run.status = "completed";
      await fixture.db.insert(evaluations).values(toEvaluationInsert(run));
      await fixture.db.insert(trials).values(
        run.trials.map((trial, index) => {
          const failed = i === 0 && index === 0;
          return toTrialInsert(
            run.id,
            index,
            {
              ...trial,
              status: "completed",
              modelVerified: true,
              rewards: { reward: failed ? 0 : 1 },
              apiCostUsd: 0.1,
              ...(failed
                ? { failureSummary: { text: "It missed the first case.", model: "test" } }
                : {}),
            },
            `synthetic-output/${run.id}/${index}`,
          );
        }),
      );
    }

    const url = `${fixture.base}/results`;
    const reports = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const response = await fixture.request(url);
        expect(response.status).toBe(200);
        return response.json();
      }),
    );
    const report = reports[0];
    for (const repeated of reports.slice(1)) expect(repeated).toEqual(report);
    expect(report.tasks).toBe(114); // Includes the fixture's existing approved but unscored task.
    expect(report.configurations).toHaveLength(24);
    const weakest = report.configurations.at(-1);
    expect(weakest).toMatchObject({
      key: '["synthetic-0","codex","high"]',
      scored: 113,
      passed: 112,
    });
    expect(weakest.costPerTaskUsd).toBeCloseTo(0.1);
    const detail = await fixture.request(`${url}?runId=synthetic-run&taskId=task-0`);
    expect(detail.status).toBe(200);
    const { taskResults } = await detail.json();
    expect(taskResults).toHaveLength(1);
    expect(taskResults[0].results).toContainEqual(
      expect.objectContaining({
        configuration: weakest.key,
        passed: false,
        failureSummary: "It missed the first case.",
      }),
    );
    expect((await fixture.request(url, {}, 2)).status).toBe(404);

    const credential = await vault.credentials.create(
      fixture.repo.orgId,
      {
        name: "test",
        kind: "openrouter",
        auth: "api-key",
        value: "synthetic-key",
      },
      {},
    );
    const submitted = await fixture.request(`${fixture.base}/summaries`, {
      method: "POST",
      body: JSON.stringify({
        configurations: "top",
        summary: { credentialId: credential.id, model: "gpt-6-sol" },
      }),
    });
    expect(submitted.status).toBe(202);
    const request = requests[0];
    if (!request) throw new Error("Expected a summary request");
    expect(request.configurations).toEqual(
      report.configurations.map(({ key }: { key: string }) => key),
    );
    const models = modelReplies(() => completion("### C24\nMisses the first case."));
    try {
      await summarizeModels(fixture.artifacts, request, { vault, env: {}, redact: (text) => text });
      expect(models.requests).toHaveLength(1);
      const material = models.requests[0]?.body.messages[1]?.content;
      expect(material).toContain('<configuration label="C24" passed="112/113"');
      expect(material).toContain("It missed the first case.");
    } finally {
      models.restore();
    }
    expect((await readModelSummaries(fixture.artifacts, { repoId })).report?.summaries).toEqual([
      { configuration: weakest.key, tasks: 113, passed: 112, text: "Misses the first case." },
    ]);
    expect(trialOutputBytesRequested).toBe(0);
  } finally {
    await fixture.close();
  }
}, 20_000);
