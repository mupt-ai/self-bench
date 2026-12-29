import type { Sandbox } from "@daytonaio/sdk";
import { raceAbort, shellQuote, sleep } from "../../lib/util.js";
import { execOutput, outputTail } from "./output.js";
import { type ExecOptions, type ExecResult, wrapBashCommand } from "./types.js";

/** For installs, setup and cleanup, which name no limit of their own. */
const DEFAULT_LIMIT_MS = 10 * 60_000;
const EXIT_POLL_MS = 1_000;
/** How many times in a row Daytona may fail to say whether a command is still running. */
const MAX_POLL_FAILURES = 30;
/** How long output may keep coming after the command exits; a service it started can hold it open. */
const LAST_OUTPUT_MS = 5_000;
const END_SESSION_MS = 15_000;

export interface DaytonaCommandDefaults {
  readonly workdir?: string;
  readonly user?: string;
  /** Exports of the image's own variables, run before every command. */
  readonly profile?: string;
  readonly pollMs?: number;
}

/**
 * Runs one command in a session of its own. The script travels as a file, so neither its size nor
 * its secrets are on a command line, and it reads no input, since the session would never send any.
 */
export async function execInDaytona(
  sandbox: Sandbox,
  defaults: DaytonaCommandDefaults,
  command: string,
  options: ExecOptions = {},
): Promise<ExecResult> {
  const { process: shell, fs } = sandbox;
  const timeoutMs = options.timeoutMs || DEFAULT_LIMIT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const session = crypto.randomUUID();
  const file = `/tmp/.selfbench-${session}`;
  const cwd = options.cwd ?? defaults.workdir;
  const user = options.user ?? defaults.user ?? "root";
  const output = execOutput(options.onOutput);
  const take = (stream: "stdout" | "stderr") => (chunk: string) => output.take(stream, chunk);

  const launch = async (): Promise<string> => {
    const script = wrapBashCommand(command, {
      ...(cwd ? { cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    await fs.uploadFile(Buffer.from(`${defaults.profile ?? ""}${script}\n`), file);
    const run =
      user === "root"
        ? `bash ${file}`
        : `name=$(id -nu ${shellQuote(user)}) && chown "$name" ${file} && su -s /bin/bash "$name" -c ${shellQuote(`bash ${file}`)}`;
    const wrapped = `chmod 600 ${file}; ${run} </dev/null; code=$?; rm -f ${file}; exit $code`;
    signal.throwIfAborted();
    await shell.createSession(session);
    signal.throwIfAborted();
    const { cmdId } = await shell.executeSessionCommand(session, {
      command: `bash -c ${shellQuote(wrapped)}`,
      runAsync: true,
    });
    if (!cmdId) throw new Error(`Daytona did not start a command in sandbox ${sandbox.id}`);
    return cmdId;
  };

  const exitOf = async (cmdId: string): Promise<number> => {
    for (let failures = 0; ; ) {
      try {
        const { exitCode } = await raceAbort(shell.getSessionCommand(session, cmdId), signal);
        if (typeof exitCode === "number") return exitCode;
        failures = 0;
      } catch (error) {
        signal.throwIfAborted();
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) throw error;
      }
      await raceAbort(sleep(defaults.pollMs ?? EXIT_POLL_MS), signal);
    }
  };

  const launched = launch();
  try {
    const cmdId = await raceAbort(launched, signal);
    let complete = false;
    const streamed = shell
      .getSessionCommandLogs(session, cmdId, take("stdout"), take("stderr"))
      .then(
        () => {
          complete = true;
        },
        () => undefined,
      );
    const exitCode = await exitOf(cmdId);
    await Promise.race([streamed, sleep(LAST_OUTPUT_MS)]);
    // A stream that dropped, stalled or closed with nothing may have missed output; Daytona keeps
    // the whole of it.
    const silent = !output.text("stdout") && !output.text("stderr");
    const whole =
      !complete || silent
        ? await raceAbort(shell.getSessionCommandLogs(session, cmdId), signal).catch(
            () => undefined,
          )
        : undefined;
    // The session stays open: ending it would end any service the command started.
    return {
      stdout: whole?.stdout ? outputTail(whole.stdout) : output.text("stdout"),
      stderr: whole?.stderr ? outputTail(whole.stderr) : output.text("stderr"),
      exitCode,
    };
  } catch (error) {
    // Out of time or cancelled: ending the session ends the command, before its wrapper removes the
    // script. Both go now, and again once a launch still under way has settled.
    const cleanUp = () => Promise.allSettled([shell.deleteSession(session), fs.deleteFile(file)]);
    const again = launched.then(cleanUp, cleanUp);
    await Promise.race([Promise.all([cleanUp(), again]), sleep(END_SESSION_MS)]);
    if (deadline.aborted && !options.signal?.aborted) {
      const late = new Error(`Command exceeded its ${Math.round(timeoutMs / 1000)}s time limit`);
      late.name = "TimeoutError";
      throw late;
    }
    throw error;
  }
}

const IMAGE_USER = "/tmp/.selfbench-image-user";

/** The Dockerfile line that notes the user an image ends as, before it is made to end as root. */
export const NOTE_IMAGE_USER = `RUN (id -un || id -u) > ${IMAGE_USER}`;

/** The user NOTE_IMAGE_USER noted. A sandbox that can't say is deleted, not run as root. */
export async function imageUser(sandbox: Sandbox): Promise<string> {
  try {
    const name = (await sandbox.fs.downloadFile(IMAGE_USER)).toString().trim();
    if (name) return name;
    throw new Error("the build noted none");
  } catch (cause) {
    await sandbox.delete().catch(() => undefined);
    throw new Error("Could not read which user the task's image runs as on Daytona", { cause });
  }
}
