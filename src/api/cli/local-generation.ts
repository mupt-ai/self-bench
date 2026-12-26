import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import {
  type LocalAttempt,
  localAttemptSchema,
  localPayloadLimit,
  localTransferTimeout,
} from "../../contracts/local-generation.js";
import { requestJson } from "./api-client.js";

const settings = JSON.stringify({
  disableAllHooks: true,
  autoMemoryEnabled: false,
  fastMode: false,
  enableArtifact: false,
});
const restricted = [
  "--restricted",
  "--setting-sources",
  "",
  "--settings",
  settings,
  "--disable-slash-commands",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--tools",
  "",
  "--disallowedTools",
  "*",
  "--permission-mode",
  "dontAsk",
];
const completion = z.object({
  is_error: z.literal(false),
  result: z.string(),
  modelUsage: z.record(z.string(), z.unknown()),
});

/** Fresh directory, no repo files, no inherited API keys, no tools, no hooks or MCP. */
function claude(
  args: string[],
  cwd: string,
  input?: string,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "claude",
      args,
      {
        cwd,
        env: {
          HOME: homedir(),
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          CLAUDE_CONFIG_DIR: profile(),
        },
        timeout: input ? 10 * 60_000 : 10_000,
        maxBuffer: localPayloadLimit * 2,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) =>
        error
          ? reject(
              new Error(
                "Claude Code did not complete. Check your native login and access to the selected model.",
              ),
            )
          : resolve(stdout),
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

function profile() {
  return join(homedir(), ".selfbench", "claude-code");
}

async function checkClaude(cwd: string) {
  const version = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)/.exec(await claude(["--version"], cwd));
  if (
    !version ||
    Number(version[1]) !== 2 ||
    Number(version[2]) < 1 ||
    (Number(version[2]) === 1 && Number(version[3]) < 354)
  )
    throw new Error(
      "Install or update the official Claude Code client (2.1.354 or newer in the 2.x series).",
    );
  const status = await claude(["auth", "status"], cwd)
    .then((stdout) => {
      return z
        .object({
          loggedIn: z.literal(true),
          authMethod: z.literal("claude.ai"),
          apiProvider: z.literal("firstParty"),
        })
        .safeParse(JSON.parse(stdout)).success;
    })
    .catch(() => false);
  if (!status)
    throw new Error(
      'Sign in directly to Claude Code first: CLAUDE_CONFIG_DIR="$HOME/.selfbench/claude-code" claude auth login',
    );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function completeAttempt(
  path: string,
  job: LocalAttempt,
  terminal: AbortSignal,
  execute: (signal: AbortSignal) => Promise<Record<string, unknown>>,
) {
  const lease = randomUUID();
  const send = (
    action: "claim" | "heartbeat" | "upload" | "complete",
    result?: Record<string, unknown>,
  ) =>
    requestJson(
      path,
      "POST",
      { id: job.id, lease, action, ...(result && { result }) },
      {
        redirect: "error",
        signal: AbortSignal.any([
          terminal,
          AbortSignal.timeout(action === "complete" ? localTransferTimeout : 5_000),
        ]),
      },
    );
  await send("claim");
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, terminal]);
  const heartbeat = (async () => {
    while (!signal.aborted) {
      await setTimeout(3_000, undefined, { signal });
      await send("heartbeat");
    }
  })().catch(() => controller.abort());
  try {
    signal.throwIfAborted();
    const result = await execute(signal);
    signal.throwIfAborted();
    // Drain any in-flight heartbeat before reserving the bounded upload window.
    // The server checks the same live key, membership and lease again on completion.
    controller.abort();
    await heartbeat;
    await send("upload");
    await send("complete", result);
  } finally {
    controller.abort();
    await heartbeat;
  }
}

export async function runLocalGeneration(path: string) {
  if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Run on My Mac requires an interactive Mac terminal. Each attempt needs explicit approval.",
    );
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const session = new AbortController();
  terminal.once("close", () => session.abort());
  terminal.once("SIGINT", () => session.abort());
  const cwd = await mkdtemp(join(tmpdir(), "selfbench-claude-"));
  try {
    await mkdir(profile(), { recursive: true, mode: 0o700 });
    await checkClaude(cwd);
    console.log("Waiting for local generation. Keep this terminal open; press Ctrl-C to leave.");
    for (;;) {
      const { job } = await requestJson(path, "GET", undefined, {
        redirect: "error",
        signal: AbortSignal.any([session.signal, AbortSignal.timeout(localTransferTimeout)]),
      });
      if (job === null) {
        await setTimeout(2_000, undefined, { signal: session.signal });
        continue;
      }
      const attempt = localAttemptSchema.parse(job);
      const answer = await terminal.question(
        `\n${attempt.stage} with Claude Code (${attempt.model}). Send this attempt’s repository context to Anthropic under your Claude plan? Paid usage credits may apply. Type yes to approve: `,
        { signal: session.signal },
      );
      if (answer.trim() !== "yes") throw new Error("Not approved. No model was called.");
      await checkClaude(cwd);
      await completeAttempt(path, attempt, session.signal, async (signal) => {
        const stdout = await claude(
          [
            "-p",
            ...restricted,
            "--no-session-persistence",
            "--output-format",
            "json",
            "--effort",
            "high",
            "--model",
            attempt.model,
            "--",
          ],
          cwd,
          `${attempt.prompt}\n\nReturn exactly one JSON object with no markdown, matching this schema:\n${JSON.stringify(attempt.schema)}`,
          signal,
        );
        const parsed = completion.safeParse(parseJson(stdout));
        if (!parsed.success) throw new Error("Claude Code did not return a structured result.");
        const models = Object.keys(parsed.data.modelUsage);
        if (!models.length || models.some((model) => !model.startsWith(`claude-${attempt.model}-`)))
          throw new Error("Claude Code did not confirm the selected model family.");
        const result = z.record(z.string(), z.unknown()).safeParse(parseJson(parsed.data.result));
        if (!result.success) throw new Error("Claude Code did not return a structured result.");
        return result.data;
      });
      console.log(
        "Result submitted. Waiting for the next attempt; press Ctrl-C when the batch is finished.",
      );
    }
  } catch (error) {
    if (!session.signal.aborted) throw error;
  } finally {
    terminal.close();
    await rm(cwd, { recursive: true, force: true });
  }
}
