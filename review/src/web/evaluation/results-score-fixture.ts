import { at, errored, passed, run } from "./results-fixture";

export const scoreRuns = [
  run("golf-initial", { createdAt: at(100) }, [passed("swing-333")]),
  run("golf-rescore", { createdAt: at(50) }, [
    {
      ...passed("swing-333"),
      rewards: { reward: 0.25 },
      rubric: {
        score: 0.25,
        passThreshold: 1,
        passed: false,
        criteria: [
          { id: "Ball Contact", score: 1, weight: 1 },
          { id: "Swing Direction", score: 0, weight: 3 },
        ],
      },
    },
    { ...passed("swing-zero"), rewards: { reward: 0 } },
    passed("swing-full"),
    { ...errored("swing-error", "Verifier did not finish"), rewards: { reward: 1 } },
    { ...passed("swing-ungraded"), rewards: {} },
  ]),
  run("golf-retry", { createdAt: at(25) }, [errored("swing-333", "Sandbox unavailable")]),
];

export const scoreTasks = [
  "swing-333",
  "swing-zero",
  "swing-full",
  "swing-error",
  "swing-ungraded",
  "swing-missing",
].map((taskId) => ({ runId: "batch-1", taskId }));
