import { describe, expect, test } from "bun:test";
import { AUTHOR_VERIFY_BUDGET } from "../../../src/contracts/index.js";
import {
  acceptingActivities,
  authorCandidates,
  candidate,
  draft,
  redReport,
  ref,
} from "../../support/workflow-fixture.js";

describe("SelfBench verify turns", () => {
  test("each verify ends a turn and the next turn resumes with its report and draft", async () => {
    const activities = acceptingActivities([candidate("turns", 1)]);
    const turns: {
      turn: number;
      verifiesLeft: number;
      session?: string;
      draft?: string;
      report?: string;
    }[] = [];
    activities.runAuthoringTurn = async ({ candidate: value, turn, ...input }) => {
      turns.push({
        turn,
        verifiesLeft: input.verifiesLeft,
        ...(input.session ? { session: input.session.uri } : {}),
        ...(input.draft ? { draft: input.draft.sourceBundle.uri } : {}),
        ...(input.report ? { report: input.report.uri } : {}),
      });
      return {
        kind: turn < 3 ? "verify" : "submitted",
        task: draft(value.candidateId, `-t${turn}`),
        session: ref(`file:///session-t${turn}`),
      };
    };
    const checks: string[] = [];
    const original = activities.compileAndVerify;
    activities.compileAndVerify = async (input) => {
      checks.push(`${input.task.sourceBundle.uri}@${input.turn ?? "submit"}`);
      if (input.turn === undefined) return await original(input);
      return {
        report: redReport(input.stage, input.round, input.task.taskId, { oracle: true }),
        reportRef: ref(`file:///verify-t${input.turn}`),
      };
    };

    const result = await authorCandidates(activities);

    expect(result.acceptedTaskIds).toEqual(["turns-task"]);
    expect(turns).toEqual([
      { turn: 1, verifiesLeft: AUTHOR_VERIFY_BUDGET },
      {
        turn: 2,
        verifiesLeft: AUTHOR_VERIFY_BUDGET - 1,
        session: "file:///session-t1",
        draft: "file:///turns-t1/source-task.tar.gz",
        report: "file:///verify-t1",
      },
      {
        turn: 3,
        verifiesLeft: AUTHOR_VERIFY_BUDGET - 2,
        session: "file:///session-t2",
        draft: "file:///turns-t2/source-task.tar.gz",
        report: "file:///verify-t2",
      },
    ]);
    expect(checks).toEqual([
      "file:///turns-t1/source-task.tar.gz@1",
      "file:///turns-t2/source-task.tar.gz@2",
      "file:///turns-t3/source-task.tar.gz@submit",
    ]);
  });

  test("never verifies past the budget and rejects a round that never submits", async () => {
    const activities = acceptingActivities([candidate("endless", 1)]);
    const turns: number[] = [];
    activities.runAuthoringTurn = async ({ candidate: value, turn }) => {
      turns.push(turn);
      return {
        kind: "verify",
        task: draft(value.candidateId, `-t${turn}`),
        session: ref(`file:///session-t${turn}`),
      };
    };
    let checks = 0;
    activities.compileAndVerify = async (input) => {
      checks += 1;
      return {
        report: redReport(input.stage, input.round, input.task.taskId, { oracle: true }),
        reportRef: ref(`file:///verify-t${input.turn}`),
      };
    };

    const result = await authorCandidates(activities);

    expect(result.acceptedTaskIds).toEqual([]);
    expect(turns).toEqual(Array.from({ length: AUTHOR_VERIFY_BUDGET + 1 }, (_, i) => i + 1));
    expect(checks).toBe(AUTHOR_VERIFY_BUDGET);
  });

  test("a green verify auto-submits straight to review, propagates cache across rounds, and bakes final images once on acceptance", async () => {
    const activities = acceptingActivities([candidate("fast", 1)]);
    const events: string[] = [];
    const seenCaches: unknown[] = [];
    activities.runAuthoringTurn = async ({ candidate: value, round, turn }) => {
      events.push(`author:r${round}t${turn}`);
      return {
        kind: "verify",
        task: draft(value.candidateId, `-r${round}t${turn}`),
        session: ref(`file:///session-r${round}t${turn}`),
      };
    };
    const original = activities.compileAndVerify;
    const baseImage = `us-central1-docker.pkg.dev/p/tasks/r/fast/base@sha256:${"a".repeat(64)}`;
    const gate = ref("file:///gate-task.tar.gz");
    activities.compileAndVerify = async (input) => {
      events.push(`verify:r${input.round}t${input.turn ?? "submit"}`);
      seenCaches.push(input.cache);
      const cache = {
        snapshot: ref("file:///repo.tar.gz"),
        base: { digest: "1".repeat(64), image: baseImage },
      };
      if (input.round === 1 && input.turn === 1) {
        return {
          report: redReport(input.stage, input.round, input.task.taskId, { oracle: true }),
          reportRef: ref("file:///verify-r1t1"),
          baseImage,
          gate,
          cache,
        };
      }
      const green = await original(input);
      return { ...green, baseImage, gate, cache };
    };
    activities.runReviewRound = async ({ round }) => {
      events.push(`review:r${round}`);
      if (round === 1) {
        return {
          kind: "suggestions",
          session: ref("file:///review-1"),
          summary: "clarify instruction",
          suggestions: "tighten wording",
        };
      }
      return { kind: "accepted", session: ref("file:///review-2"), reason: "looks great" };
    };
    const baked: string[] = [];
    activities.bakeTaskImages = async ({ baseImage: base }) => {
      events.push("bake");
      baked.push(base);
      return {
        agent: `us-central1-docker.pkg.dev/p/tasks/r/fast/agent@sha256:${"b".repeat(64)}`,
        verifier: `us-central1-docker.pkg.dev/p/tasks/r/fast/verifier@sha256:${"c".repeat(64)}`,
      };
    };

    const result = await authorCandidates(activities);

    expect(result.acceptedTaskIds).toEqual(["fast-task"]);
    // Green verify in round 1 and round 2 skips both the extra submit turn and duplicate verify,
    // and final images are baked only once after review round 2 accepts.
    expect(events).toEqual([
      "author:r1t1",
      "verify:r1t1",
      "author:r1t2",
      "verify:r1t2",
      "review:r1",
      "author:r2t1",
      "verify:r2t1",
      "review:r2",
      "bake",
    ]);
    expect(baked).toEqual([baseImage]);
    expect(seenCaches[0]).toBeUndefined();
    expect(seenCaches[1]).toMatchObject({ base: { image: baseImage } });
    expect(seenCaches[2]).toMatchObject({ base: { image: baseImage } });
  });

  test("a rejected candidate never bakes final images", async () => {
    const activities = acceptingActivities([candidate("drop", 1)]);
    const original = activities.compileAndVerify;
    activities.compileAndVerify = async (input) => ({
      ...(await original(input)),
      baseImage: `us-central1-docker.pkg.dev/p/tasks/r/drop/base@sha256:${"a".repeat(64)}`,
      gate: ref("file:///gate-task.tar.gz"),
    });
    activities.runReviewRound = async () => ({
      kind: "rejected",
      candidateId: "drop",
      reason: "unfair test",
    });
    let baked = 0;
    activities.bakeTaskImages = async () => {
      baked += 1;
      return undefined;
    };

    const result = await authorCandidates(activities);

    expect(result.acceptedTaskIds).toEqual([]);
    expect(baked).toBe(0);
  });

  test("a new round starts at turn 1 with a fresh budget, the submission report, and its draft", async () => {
    const activities = acceptingActivities([candidate("rounds", 1)]);
    const starts: { round: number; turn: number; verifiesLeft: number; report?: string }[] = [];
    activities.runAuthoringTurn = async ({ candidate: value, round, turn, ...input }) => {
      starts.push({
        round,
        turn,
        verifiesLeft: input.verifiesLeft,
        ...(input.report ? { report: input.report.uri } : {}),
      });
      return {
        kind: round === 1 && turn === 1 ? "verify" : "submitted",
        task: draft(value.candidateId, `-r${round}t${turn}`),
        session: ref(`file:///session-r${round}t${turn}`),
      };
    };
    const original = activities.compileAndVerify;
    activities.compileAndVerify = async (input) =>
      input.round === 1
        ? {
            report: redReport(input.stage, input.round, input.task.taskId, { oracle: true }),
            reportRef: ref(`file:///report-r1${input.turn ? `t${input.turn}` : ""}`),
          }
        : await original(input);

    const result = await authorCandidates(activities);

    expect(result.acceptedTaskIds).toEqual(["rounds-task"]);
    expect(starts).toEqual([
      { round: 1, turn: 1, verifiesLeft: AUTHOR_VERIFY_BUDGET },
      { round: 1, turn: 2, verifiesLeft: AUTHOR_VERIFY_BUDGET - 1, report: "file:///report-r1t1" },
      { round: 2, turn: 1, verifiesLeft: AUTHOR_VERIFY_BUDGET, report: "file:///report-r1" },
    ]);
  });
});
