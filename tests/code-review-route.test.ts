import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { codeReviewRoute } from "../src/api/routes/code-review.js";
import { codeReviewCountsRoute } from "../src/api/routes/code-review-counts.js";
import type { PullRequestRoutesOptions } from "../src/api/routes/pull-requests.js";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { VALIDATIONBENCH_PROTOCOL } from "../src/code-review/scoring.js";
import { reviewStore } from "../src/code-review/store.js";
import type { User } from "../src/db/users.js";

test("review cases are versioned and require both workspace membership and live repository access", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-route-"));
  try {
    const artifacts = new LocalArtifactStore(root);
    const store = reviewStore(artifacts, 7, 8);
    const first = await store.saveCase({
      id: "seed",
      repository: "org/repo",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      source: "incident",
      pullNumber: 1,
      confidence: "high",
      bugs: [
        {
          id: "bug",
          path: "index.ts",
          line: 1,
          mechanism: "old",
          impact: "crash",
          evidence: "private",
        },
      ],
      provenance: [],
    });
    const revised = await store.saveCase({ ...first, confidence: "medium" });
    expect(first.id).not.toBe(revised.id);
    expect(await store.readCase(first.id)).toEqual(first);
    expect(await reviewStore(artifacts, 6, 8).readCase(first.id)).toBeUndefined();
    expect(await reviewStore(artifacts, 7, 9).readCase(first.id)).toBeUndefined();
    const publicUrl = "https://app.test";
    let allowed = true;
    let member = true;
    let listed = true;
    let pause: (() => Promise<void>) | undefined;
    const options = {
      artifacts,
      reviewRuns: {
        jobs: { expire: async () => {}, read: async () => undefined },
        dispatch: async () => {},
      },
      publicUrl,
      auth: { githubApiUrl: "https://api.github.com" },
      users: {
        gitHubToken: async () => "mock",
        orgsFor: async () =>
          member ? [{ id: 7, login: "org", kind: "org", github: [{ login: "org" }] }] : [],
      },
      repos: {
        list: async () => [
          { id: 8, kind: "github", githubId: 11, fullName: "org/repo", codeReview: true },
          { id: 9, kind: "github", githubId: 12, fullName: "org/other", codeReview: false },
        ],
        find: async () => ({
          id: 8,
          kind: "github",
          prBenchmark: false,
          codeReview: listed,
          githubId: 11,
          fullName: "org/repo",
        }),
      },
      fetchImpl: async (input: string) => {
        await pause?.();
        if (input.endsWith("/repos/org/repo"))
          return Response.json({
            full_name: "org/repo",
            name: "repo",
            id: allowed ? 11 : 12,
            private: true,
          });
        if (input.endsWith("/pulls/3")) return Response.json({ number: 3, user: { type: "Bot" } });
        throw new Error("unexpected GitHub read");
      },
    } as unknown as PullRequestRoutesOptions;
    async function call(suffix = "", body?: unknown, origin = publicUrl) {
      let status = 0;
      let result = "";
      const response = {
        setHeader() {},
        writeHead(n: number) {
          status = n;
        },
        end(v: string) {
          result = v;
        },
      } as unknown as ServerResponse;
      const request = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
        method: body ? "POST" : "GET",
        headers: { origin, "content-type": "application/json" },
      }) as IncomingMessage;
      const url = new URL(`/api/orgs/org/repos/org/repo/code-review${suffix}`, publicUrl);
      expect(
        await codeReviewRoute(options, request, url, response, { id: 1, githubId: 2 } as User),
      ).toBe(true);
      return { status, data: JSON.parse(result) };
    }
    listed = false;
    expect((await call()).status).toBe(409);
    listed = true;
    expect((await call()).data.cases).toHaveLength(2);
    expect((await call("/run", { caseId: first.id, seed: first })).status).toBe(400);
    const archive = `/${first.id}.tar.gz`;
    expect((await call(archive)).status).toBe(410);
    expect((await call("/approve", { caseId: first.id })).status).toBe(409);
    expect((await store.states()).get(first.id)).toBeUndefined();
    expect((await store.states()).get(revised.id)).toBeUndefined();
    let counted = "";
    await codeReviewCountsRoute(
      options,
      { method: "GET" } as IncomingMessage,
      new URL("/api/orgs/org/code-review-counts", publicUrl),
      {
        setHeader() {},
        writeHead() {},
        end: (v: string) => (counted = v),
      } as unknown as ServerResponse,
      { id: 1 } as User,
    );
    // Only repositories on Code Review are counted.
    expect(JSON.parse(counted)).toEqual({
      counts: { "org/repo": { cases: 2, needsReview: 2, approved: 0 } },
    });
    expect((await call("/reject", { caseId: first.id })).status).toBe(409);
    expect((await call(archive)).status).toBe(410);
    const credentialId = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";
    const reviewer = { credentialId, model: "openai/gpt-6.2-sol" };
    const judge = { credentialId, model: "claude-sonnet-5-5" };
    const current = await store.saveCase({
      ...first,
      protocol: VALIDATIONBENCH_PROTOCOL,
      bugs: first.bugs.map((bug) => ({ ...bug, severity: "P1" })),
    });
    const run = {
      requestId: credentialId,
      caseId: current.id,
      reviewer,
      novelJudges: [judge, reviewer],
      confirmSpend: true,
    };
    expect((await call("/run", run)).status).toBe(409); // approval required
    await call("/approve", { caseId: current.id });
    expect((await call("/run", { ...run, maxCostUsd: 0 })).status).toBe(400);
    expect((await call("/run", { ...run, confirmSpend: false })).status).toBe(400);
    expect((await call("/run", { ...run, context: "diff" })).status).toBe(400);
    expect((await call("/run", { ...run, novelJudges: [judge, judge] })).data.error).toContain(
      "one Anthropic",
    );

    expect((await call("/run", { ...run, caseId: first.id })).status).toBe(409); // excluded
    expect((await call("/run", run, "https://not-app.test")).status).toBe(403);
    expect((await call("/reject", { caseId: current.id })).status).toBe(200);
    const previous = (await store.states()).get(current.id)?.revision;
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    pause = () => {
      pause = undefined;
      waiting.resolve();
      return resume.promise;
    };
    const delayed = call("/approve", { caseId: current.id, revision: previous });
    await waiting.promise;
    expect((await call("/reject", { caseId: current.id })).status).toBe(200);
    resume.resolve();
    expect((await delayed).status).toBe(409);
    expect((await store.states()).get(current.id)?.state).toBe("rejected");
    expect(await store.counts()).toEqual({ cases: 2, needsReview: 2, approved: 0 });
    const latest = (await store.states()).get(current.id)?.revision;
    expect(latest).not.toBe(previous);
    expect((await call("/approve", { caseId: current.id })).status).toBe(409);
    expect((await call("/approve", { caseId: current.id, revision: latest })).status).toBe(200);
    expect((await store.states()).get(current.id)?.state).toBe("accepted");
    expect((await call("/run", { ...run, caseId: first.id })).data.error).toContain(
      "no valid ValidationBench answer key",
    );
    // A saved diff opens every version of the case, archived or current, without the repository.
    await store.saveDiff(first, "saved diff");
    const opened = [await call(`/${first.id}/files`), await call(`/${current.id}/files`)];
    expect(opened.map(({ data }) => [data.files[0].path, data.files[0].text])).toEqual([
      ["environment/review.diff", "saved diff"],
      ["review.diff", "saved diff"],
    ]);
    allowed = false;
    expect((await call(`/${first.id}/files`)).status).toBe(403);
    expect((await call()).status).toBe(403);
    member = false;
    expect((await call()).status).toBe(404);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
