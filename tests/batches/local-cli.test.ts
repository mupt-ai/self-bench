import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fixture, ROOT } from "../support/batch-fixture.js";

test.skipIf(process.platform !== "darwin")(
  "Mac terminal requires approval before invoking an isolated native client",
  async () => {
    const f = await fixture({ local: true });
    const allowed = process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
    process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = "true";
    try {
      const started = await f.request(ROOT, {
        method: "POST",
        body: JSON.stringify({
          candidateCounts: { easy: 1, medium: 0, hard: 0 },
          generation: {
            sandbox: "docker",
            modelAccess: "local",
            authorModel: "fable",
            verifierModel: "fable",
            reasoning: "high",
          },
        }),
      });
      expect(started.status).toBe(202);
    } finally {
      if (allowed === undefined) delete process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
      else process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = allowed;
    }
    const runId = f.started[0]?.runId;
    if (!runId) throw new Error("Expected a local batch");
    const scope = { runId, repoId: f.repo.id, orgId: f.tenant.id, owner: f.user.id };
    const job = {
      id: randomUUID(),
      stage: "discovery",
      model: "fable",
      schema: {},
      prompt: "Synthetic data",
    } as const;
    await f.local.enqueue(scope, job);
    const key = await f.keys.create(f.user.id, {
      name: "fixture",
      scope: "write",
      subscriptions: true,
    });
    const origin = new URL((await f.request(ROOT)).url).origin;
    await writeFile(
      resolve(f.directory, "claude"),
      `#!/bin/sh
set -eu
[ -z "\${ANTHROPIC_API_KEY:-}\${SELFBENCH_API_KEY:-}" ]
[ "$CLAUDE_CONFIG_DIR" = "$HOME/.selfbench/claude-code" ]
case "$1" in
--version) echo '2.1.354 (Claude Code)' ;;
auth) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}' ;;
-p) case "$*" in *--restricted*--strict-mcp-config*--tools*--no-session-persistence*'--model fable'*) ;; *) exit 1 ;; esac
  /usr/bin/grep -q 'Synthetic data'
  echo '{"is_error":false,"modelUsage":{"claude-fable-5-2":{}},"result":"{\\"pullRequests\\":[7]}"}' ;;
*) exit 1 ;;
esac`,
      { mode: 0o700 },
    );
    for (const approve of [false, true]) {
      let text = "";
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          resolve("src/api/cli/bin.ts"),
          "repo",
          "batch",
          "local",
          runId,
          "--org",
          "team",
          "--repo",
          "owner/repo",
        ],
        {
          cwd: f.directory,
          env: {
            HOME: f.directory,
            PATH: f.directory,
            SELFBENCH_API_URL: origin,
            SELFBENCH_API_KEY: key.secret,
            ANTHROPIC_API_KEY: "must-not-inherit",
          },
          terminal: {
            data(_, chunk) {
              text += Buffer.from(chunk).toString();
            },
          },
        },
      );
      try {
        for (let i = 0; i < 100 && !text.includes("Type yes") && proc.exitCode === null; i++)
          await setTimeout(30);
        expect(text).toContain("Type yes");
        expect(await f.local.next(scope, key.key.id)).toEqual(job);
        proc.terminal?.write(approve ? "yes\r" : "no\r");
        for (
          let i = 0;
          i < 100 &&
          !text.includes(approve ? "Result submitted" : "Not approved") &&
          proc.exitCode === null;
          i++
        )
          await setTimeout(30);
        expect(text).toContain(approve ? "Result submitted" : "Not approved");
        expect(await f.local.outcome(scope, job.id)).toEqual(
          approve ? { kind: "done", result: { pullRequests: [7] } } : { kind: "waiting" },
        );
      } finally {
        proc.kill();
        await proc.exited;
        proc.terminal?.close();
      }
    }
  },
  15000,
);
