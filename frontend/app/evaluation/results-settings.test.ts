import { expect, test } from "bun:test";
import { eligibleTrial } from "../../../src/evaluation/eligible";
import { type CredentialFacts, resultsBySetting } from "../../../src/public/release-results";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { vendorName } from "../../shared/lib/results-format";
import { at, credentials, errored, NOW, passed, run, type TrialSpec } from "./results-fixture";
import { configurationsOf } from "./results-model";
import { configurationDetail } from "./results-presentation";

/**
 * One catalog model reached four ways: its provider's API key, OpenRouter, a ChatGPT sign-in, and a
 * Dari connection.
 */
const sol = { model: "gpt-6.1-sol", modelName: "openai/gpt-6.1-sol", modelLabel: "gpt-6.1-sol" };
const viaKey = (id: string, options: Partial<EvaluationRun>, trials: TrialSpec[]) =>
  run(id, { ...sol, ...options }, trials);
const viaOpenRouter = (id: string, options: Partial<EvaluationRun>, trials: TrialSpec[]) =>
  run(
    id,
    {
      ...options,
      model: "openai/gpt-6.1-sol",
      modelName: "openrouter/openai/gpt-6.1-sol",
      modelLabel: "openai/gpt-6.1-sol",
      credentials: {
        modelCredentialId: "managed-model",
        sandboxCredentialId: "modal",
        provider: "openrouter",
      },
    },
    trials,
  );
const viaSignIn = (id: string, options: Partial<EvaluationRun>, trials: TrialSpec[]) =>
  run(
    id,
    {
      ...sol,
      ...options,
      credentials: {
        modelCredentialId: "chatgpt",
        sandboxCredentialId: "modal",
        provider: "openai",
        auth: "codex-login",
      },
    },
    trials,
  );
const viaDari = (id: string, options: Partial<EvaluationRun>, trials: TrialSpec[]) =>
  run(
    id,
    {
      ...sol,
      modelName: "dari-link/openai/gpt-6.1-sol",
      ...options,
      credentials: {
        modelCredentialId: "dari",
        sandboxCredentialId: "modal",
        provider: "dari-link",
        auth: "dari-link",
      },
    },
    trials,
  );
const crash = (taskId: string) => errored(taskId, "Harbor exited with code 137");

test("a model's routes are one configuration, as in a release, and each run says its route", () => {
  const configurations = configurationsOf(
    [
      viaKey("key", { batchId: "c1", createdAt: at(300) }, [passed("task-1"), passed("task-2")]),
      viaOpenRouter("router", { batchId: "c2", createdAt: at(200) }, [crash("task-1")]),
      // One batch may run a model two ways; each run keeps its own row.
      viaSignIn("sign-in", { batchId: "c2", createdAt: at(100) }, [
        { ...passed("task-2"), finishedAt: at(50) },
      ]),
      viaDari("dari", { batchId: "c3", createdAt: at(50) }, [crash("task-2")]),
    ],
    credentials,
    NOW,
  );
  expect(configurations).toHaveLength(1);
  const [configuration] = configurations;
  expect(configuration).toMatchObject({
    label: "GPT-6.1 Sol",
    provider: "openai",
    modelName: "openai/gpt-6.1-sol",
    routes: ["OpenAI API Key", "OpenRouter", "ChatGPT Sign-In", "OpenAI via Dari"],
  });
  expect(configuration?.batches.map((batch) => [batch.id, batch.route])).toEqual([
    ["key", "OpenAI API Key"],
    ["router", "OpenRouter"],
    ["sign-in", "ChatGPT Sign-In"],
    ["dari", "OpenAI via Dari"],
  ]);
  // OpenRouter's crash doesn't replace the API key's pass; the sign-in's later pass does.
  expect(configuration?.latest.map((result) => [result.trial.taskId, result.run.id])).toEqual([
    ["task-1", "key"],
    ["task-2", "sign-in"],
  ]);
});

test("a model a Dari plan resells is that model, by its vendor, as runs saved by the plan's name were", () => {
  const glm = { model: "glm-5.3", modelLabel: "GLM 5.3" };
  const [configuration, ...rest] = configurationsOf(
    [
      run(
        "router",
        {
          ...glm,
          modelName: "openrouter/z-ai/glm-5.3",
          createdAt: at(300),
          credentials: {
            modelCredentialId: "managed-model",
            sandboxCredentialId: "modal",
            provider: "openrouter",
          },
        },
        [passed("task-1")],
      ),
      viaDari(
        "dari",
        {
          ...glm,
          model: "opencode-go/glm-5.3",
          modelName: "dari-link/opencode-go/glm-5.3",
          createdAt: at(200),
        },
        [passed("task-2")],
      ),
    ],
    credentials,
    NOW,
  );
  expect(rest).toEqual([]);
  expect(configuration).toMatchObject({
    label: "GLM 5.3",
    routes: ["OpenRouter", "Z.ai via Dari"],
  });
  expect(
    vendorName({
      provider: configuration?.provider ?? "",
      model: { name: configuration?.modelName ?? "" },
    }),
  ).toBe("Z.ai");
});

test("a model only a Dari connection served is shown by its name over its unchanged details", () => {
  // As the API gives the run: by the name the run recorded, or Dari's name for a run from before.
  const [configuration, ...rest] = configurationsOf(
    [
      viaDari(
        "terra",
        {
          model: "openai/gpt-6.1-terra",
          modelName: "dari-link/openai/gpt-6.1-terra",
          modelLabel: "GPT-6.1 Terra",
        },
        [passed("task-1")],
      ),
    ],
    credentials,
    NOW,
  );
  expect(rest).toEqual([]);
  expect(configuration).toMatchObject({
    label: "GPT-6.1 Terra",
    // Its identity and route stay Dari's ids.
    modelName: "dari-link/openai/gpt-6.1-terra",
  });
  expect(configuration?.key).toBe(JSON.stringify(["openai/gpt-6.1-terra", "codex", "high"]));
  expect(configuration && configurationDetail(configuration)).toBe(
    "high · Codex · OpenAI via Dari",
  );
});

test("a Dari connection's route is never a model's name, even for a model no catalog knows", () => {
  // Runs recorded the route as their label before they recorded the connection's name for it.
  const [vendor, plan] = ["openai/gpt-9-nova", "opencode-go/mimo-v9"].map((id) => {
    const [configuration] = configurationsOf(
      [viaDari(id, { model: id, modelName: `dari-link/${id}`, modelLabel: `dari-link/${id}` }, [])],
      credentials,
      NOW,
    );
    return configuration?.label;
  });
  expect([vendor, plan]).toEqual(["gpt-9-nova", "mimo-v9"]);
});

test("runs off a Dari connection keep the labels they recorded", () => {
  const [custom] = configurationsOf(
    [run("a", { credential: "gpu-a" }, [passed("task-1")])],
    credentials,
    NOW,
  );
  expect(custom?.label).toBe("llama-70b");
  const [listed] = configurationsOf(
    [
      run(
        "router",
        {
          model: "acme/coder-9",
          modelName: "openrouter/acme/coder-9",
          modelLabel: "acme/coder-9",
          credentials: {
            modelCredentialId: "managed-model",
            sandboxCredentialId: "modal",
            provider: "openrouter",
          },
        },
        [passed("task-1")],
      ),
    ],
    credentials,
    NOW,
  );
  expect(listed?.label).toBe("acme/coder-9");
});

test("custom endpoints serving one model name are one configuration, each run with its host", () => {
  const [configuration, ...rest] = configurationsOf(
    [
      run("a", { credential: "gpu-a", createdAt: at(300) }, [passed("task-1")]),
      run("b", { credential: "gpu-b", createdAt: at(200) }, [passed("task-2")]),
      // Its credential was deleted since, so the app no longer knows its endpoint.
      run("gone", { credential: "gpu-gone", createdAt: at(100) }, [passed("task-3")]),
    ],
    credentials,
    NOW,
  );
  expect(rest).toEqual([]);
  expect(configuration).toMatchObject({
    label: "llama-70b",
    provider: "custom",
    routes: ["gpu.example.test/a/v1", "gpu.example.test/b/v1", "Custom Endpoint"],
  });
  expect(configuration?.latest).toHaveLength(3);
});

test("a run from before runs recorded their credentials is left out, as a release leaves it", () => {
  const { credentials: _, ...unrecorded } = run("old", {}, [passed("task-1")]);
  const recorded = run("new", { createdAt: at(100) }, [passed("task-2")]);
  const [configuration, ...rest] = configurationsOf([unrecorded, recorded], credentials, NOW);
  expect(rest).toEqual([]);
  expect(configuration?.latest.map((result) => result.run.id)).toEqual(["new"]);
});

test("configurations and the results they count are a release's settings and its results", () => {
  const runs = [
    viaKey("key", { createdAt: at(400) }, [
      // Started first but finished last: a release counts it, as the app does.
      { ...passed("task-1"), finishedAt: at(20) },
      passed("task-2"),
    ]),
    viaOpenRouter("router", { createdAt: at(300) }, [
      { ...passed("task-1"), rewards: { reward: 0 }, finishedAt: at(60) },
      crash("task-2"),
    ]),
    viaSignIn("sign-in", { createdAt: at(200), thinking: "low" }, [passed("task-1")]),
    run("a", { credential: "gpu-a", createdAt: at(300) }, [passed("task-1")]),
    run("b", { credential: "gpu-b", createdAt: at(100) }, [
      { ...passed("task-1"), finishedAt: at(10) },
    ]),
  ];
  const release = resultsBySetting(
    runs,
    new Map<string, CredentialFacts>([
      ...credentials.map(({ id, auth, endpoint }) => [id, { auth, endpoint }] as const),
      // The server still has deleted credentials, and the ChatGPT sign-in isn't in the fixture.
      ["chatgpt", { auth: "codex-login" }],
      ["gpu-gone", { auth: "api-key" }],
    ]),
  );
  const app = configurationsOf(runs, credentials, NOW);
  expect(app.map((configuration) => configuration.key).sort()).toEqual([...release.keys()].sort());
  for (const configuration of app) {
    const counted = configuration.latest
      .filter((result) => eligibleTrial(result.trial))
      .map((result) => `${result.run.id}:${result.trial.taskId}`);
    const released = [...(release.get(configuration.key)?.results.values() ?? [])].map(
      (result) => `${result.run.id}:${result.trial.taskId}`,
    );
    expect(counted.sort()).toEqual(released.sort());
  }
  expect(app).toHaveLength(3);
});
