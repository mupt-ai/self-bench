// Opt-in smoke test for the same line-blame and four-container activities used
// by the regression workflow. Never import or check out the historical project.
import assert from "node:assert/strict";
import { traceRegression } from "../../src/code-review/history/regression.js";
import {
  type Phase,
  phases,
  type Report,
  regressionImage,
  replay,
  replayArchive,
  verified,
} from "../../src/generation/regressions/replay.js";

const image = regressionImage();
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("GitHub GraphQL requires GITHUB_TOKEN");
const repository = "pallets/click";
const plan = await traceRegression({ repository, token }, 3504);
assert.equal(plan.candidate.pullNumber, 3126);
assert.equal(plan.candidate.headSha, "8e1c9170168fcdb67f867df88d16e498673e26f3");
assert.equal(plan.candidate.proof.fixSha, "c3535905c77a29afc84861b29d3ad366ce5451bd");
const reports = {} as Record<Phase, Report>;
for (const phase of phases) {
  const bytes = await replayArchive(repository, token, plan, phase);
  const result = await replay(bytes, plan, image, AbortSignal.timeout(110000));
  reports[phase] = result;
  const outcomes = Object.values(result);
  console.log(phase, {
    selected: outcomes.length,
    failed: outcomes.filter((x) => x === "failed").length,
  });
}
const candidate = verified(plan, reports, image);
assert.equal(candidate.proof.regression?.tests.length, 3);
console.log("One reproduced regression on PR #3126.");
