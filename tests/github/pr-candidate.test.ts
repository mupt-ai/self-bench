import { afterEach, describe, expect, test } from "bun:test";
import { createTaskStore } from "../../src/db/tasks.js";
import { createTaskActivities } from "../../src/generation/tasks/activities.js";
import { taskRunId } from "../../src/generation/tasks/start.js";
import { difficultyFor, parsePullRequestRef } from "../../src/third_party/github/pr-candidate.js";
import { MERGE, prFixture, pullRequest, REPO } from "../support/pr-fixture.js";
import { type AuthServer, testAuthConfig } from "../support/site-fixture.js";

let server: AuthServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});
async function boot(options: Parameters<typeof prFixture>[0]) {
  const result = await prFixture(options);
  server = result.site;
  return result;
}

describe("add a PR", () => {
  test("lists merged human PRs with pagination without starting or recording tasks", async () => {
    const prs = Object.fromEntries(
      Array.from({ length: 22 }, (_, i) => [i + 1, pullRequest(i + 1)]),
    );
    prs[23] = pullRequest(23, { merged: false });
    prs[24] = pullRequest(24, { user: { login: "bot", type: "Bot" } });
    const { site, headers, started, hub } = await boot({ pullRequests: prs });
    const response = await site.request(`${REPO}/pull-requests`, { headers });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      pullRequests: { number: number }[];
      nextPage: number;
    };
    expect(body.pullRequests).toHaveLength(19);
    expect(body.pullRequests[0]).toMatchObject({
      number: 22,
      title: "Fix thing 22",
      author: "someone",
      mergedAt: "2026-09-01T00:00:00Z",
    });
    expect(body.nextPage).toBe(2);
    const second = await site.request(`${REPO}/pull-requests?page=2`, { headers });
    expect(await second.json()).toMatchObject({
      pullRequests: [{ number: 3 }, { number: 2 }, { number: 1 }],
      nextPage: null,
    });
    expect(started).toHaveLength(0);
    expect(await (await site.request(`${REPO}/tasks`, { headers })).json()).toEqual({ tasks: [] });
    expect(hub.calls.some((call) => call.includes("/pulls/") || call.includes("/commits/"))).toBe(
      false,
    );
    expect(
      hub.calls.some((call) =>
        decodeURIComponent(call).includes("repo:Mupt-AI/self-bench is:pr is:merged"),
      ),
    ).toBe(true);
  });

  test("listing requires authentication, tenant membership, a connected repo, and valid pagination", async () => {
    const { site, headers, started, hub } = await boot({});
    const before = hub.calls.length;
    expect((await site.request(`${REPO}/pull-requests`)).status).toBe(401);
    expect(
      (
        await site.request(`${REPO.replace("orgs/mupt-ai", "orgs/other")}/pull-requests`, {
          headers,
        })
      ).status,
    ).toBe(404);
    expect(
      (await site.request(`${REPO.replace("self-bench", "unknown")}/pull-requests`, { headers }))
        .status,
    ).toBe(404);
    for (const page of ["0", "-1", "1.5", "abc", "51"]) {
      expect((await site.request(`${REPO}/pull-requests?page=${page}`, { headers })).status).toBe(
        400,
      );
    }
    expect(
      hub.calls.slice(before).filter((call) => call !== `GET ${testAuthConfig.githubApiUrl}/user`),
    ).toEqual([]);
    expect(started).toHaveLength(0);
    expect(await (await site.request(`${REPO}/pull-requests`, { headers })).json()).toEqual({
      pullRequests: [],
      nextPage: null,
      incomplete: false,
    });
  });

  test("parses PR references and difficulty tiers", () => {
    expect(parsePullRequestRef("46", "a/b")).toBe(46);
    expect(parsePullRequestRef("#46", "a/b")).toBe(46);
    expect(parsePullRequestRef("https://github.com/A/B/pull/46", "a/b")).toBe(46);
    expect(parsePullRequestRef("https://github.com/A/B/pull/46/files", "a/b")).toBe(46);
    expect(parsePullRequestRef("https://github.com/x/y/pull/46", "a/b")).toBeUndefined();
    expect(
      parsePullRequestRef(
        "https://github.enterprise.example/A/B/pull/46/files",
        "a/b",
        "https://github.enterprise.example",
      ),
    ).toBe(46);
    expect(
      parsePullRequestRef(
        "https://github.com/A/B/pull/46",
        "a/b",
        "https://github.enterprise.example",
      ),
    ).toBeUndefined();
    expect(parsePullRequestRef("nope", "a/b")).toBeUndefined();
    expect(difficultyFor(19, 1)).toBeUndefined();
    expect(difficultyFor(20, 1)).toBe("easy");
    expect(difficultyFor(60, 1)).toBe("easy");
    expect(difficultyFor(60, 2)).toBe("medium");
    expect(difficultyFor(110, 3)).toBe("hard");
    expect(taskRunId("Mupt-AI/self-bench", 46, 1)).toBe("pr-mupt-ai-self-bench-46");
    expect(taskRunId("Mupt-AI/self-bench", 46, 2)).toBe("pr-mupt-ai-self-bench-46-a2");
  });

  test("starts one candidate workflow for a merged PR and records the task", async () => {
    const { site, headers, started, artifacts } = await boot({
      pullRequests: { 46: pullRequest(46) },
    });
    const response = await site.request(`${REPO}/tasks/from-pr`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pr: "https://github.example/Mupt-AI/self-bench/pull/46" }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      task: {
        runId: "pr-mupt-ai-self-bench-46",
        candidateId: "self-bench-pr-46",
        difficulty: "hard",
        state: "in_progress",
        stage: "authoring",
        sourcePr: 46,
        workflowId: "pr-mupt-ai-self-bench-46/candidate/self-bench-pr-46",
        startedBy: "avyay",
      },
    });
    expect(started).toHaveLength(1);
    const input = started[0]?.input;
    expect(input?.run).toMatchObject({
      runId: "pr-mupt-ai-self-bench-46",
      repository: { url: "https://github.example/Mupt-AI/self-bench", commit: MERGE },
      candidateCounts: { easy: 0, medium: 0, hard: 1 },
      authoring: { provider: "openai" },
    });
    expect(input?.candidate).toMatchObject({
      candidateId: "self-bench-pr-46",
      baseCommit: "b".repeat(40),
      completedCommit: MERGE,
      request: "Fix thing 46\n\nDetails of the fix.",
    });
    const staged = await artifacts.getByKey(
      "runs/pr-mupt-ai-self-bench-46/provenance/self-bench-pr-46.json",
    );
    expect(JSON.parse(Buffer.from(staged ?? []).toString("utf8"))).toMatchObject({
      source: { sourceType: "github-pull-request", sourcePr: 46 },
      messages: [{ role: "user" }],
    });

    const again = await site.request(`${REPO}/tasks/from-pr`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pr: 46 }),
    });
    expect(await again.json()).toMatchObject({ task: { runId: "pr-mupt-ai-self-bench-46-a2" } });
  });

  test("refuses PRs that are unmerged, too small, missing, or malformed", async () => {
    const { site, headers, started } = await boot({
      pullRequests: {
        1: pullRequest(1, { merged: false }),
        2: pullRequest(2, { additions: 5, deletions: 5 }),
        3: pullRequest(3, { user: { login: "dependabot", type: "Bot" } }),
      },
    });
    const post = (pr: unknown) =>
      site.request(`${REPO}/tasks/from-pr`, {
        method: "POST",
        headers,
        body: JSON.stringify({ pr }),
      });
    expect((await post(1)).status).toBe(422);
    expect((await post(2)).status).toBe(422);
    expect((await post(3)).status).toBe(422);
    expect((await post(999)).status).toBe(404);
    expect((await post("what")).status).toBe(400);
    expect(started).toHaveLength(0);
  });

  test("listing tasks shows what the candidate workflow wrote to its row", async () => {
    const { site, headers, artifacts } = await boot({ pullRequests: { 46: pullRequest(46) } });
    await site.request(`${REPO}/tasks/from-pr`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pr: 46 }),
    });
    const row = { runId: "pr-mupt-ai-self-bench-46", candidateId: "self-bench-pr-46" };
    const workflow = createTaskActivities({ tasks: createTaskStore(site.db), artifacts });
    const progress = {
      candidateId: row.candidateId,
      taskId: row.candidateId,
      difficulty: "hard" as const,
    };
    await workflow.recordTaskProgress({
      ...row,
      progress: { ...progress, status: "verifying", stage: "review", round: 2 },
    });
    const running = (await (await site.request(`${REPO}/tasks`, { headers })).json()) as {
      tasks: { stage: string; round?: number; state: string }[];
    };
    expect(running.tasks[0]).toMatchObject({ stage: "verifying", round: 2, state: "in_progress" });

    await workflow.settleTask({
      ...row,
      result: {
        progress: {
          ...progress,
          status: "rejected",
          stage: "review",
          round: 3,
          reason: "verifier: tests pass without the fix",
        },
      },
    });
    const done = (await (await site.request(`${REPO}/tasks`, { headers })).json()) as {
      tasks: { state: string; reasonSummary?: string }[];
    };
    expect(done.tasks[0]).toMatchObject({
      state: "rejected",
      reasonSummary: "verifier: tests pass without the fix",
    });
  });
});
