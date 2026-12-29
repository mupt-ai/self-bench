import { expect, test } from "bun:test";
import { type Daytona, DaytonaRateLimitError } from "@daytonaio/sdk";
import { SandboxCapacityError } from "../../src/sandbox/contracts.js";
import { createDaytonaTaskEnvDriver, daytonaNetwork } from "../../src/sandbox/task-env/daytona.js";
import type { NetworkPolicy, TaskImageSource } from "../../src/sandbox/task-env/index.js";

const LOGIN = { host: "reg.test", username: "grant", password: "secret-grant" };
const SITES: NetworkPolicy = { mode: "allowlist", allowedHosts: ["gw.test", "gw.test"] };
const source: TaskImageSource = {
  contextDir: "/nowhere",
  dockerImage: "reg.test/tasks/one@sha256:abc",
  taskName: "selfbench/one",
  resources: { cpus: 4, memoryMb: 8192, storageMb: 20_480 },
  buildTimeoutSec: 1500,
  registryLogin: LOGIN,
};

/** Daytona's client and one sandbox, in the order they are asked for things. */
function fakeDaytona(
  over: {
    create?: (options: { onSnapshotCreateLogs?: (chunk: string) => void }) => void | Promise<void>;
    exitCode?: () => number | undefined;
    streamDrops?: boolean;
    slowSession?: Promise<void>;
    refuseNetwork?: boolean;
    imageUser?: string | Error;
  } = {},
) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const created: Record<string, unknown>[] = [];
  const commands: string[] = [];
  const uploadLimits = new Map<string, number | undefined>();
  const logs = async (_s: string, _c: string, stdout?: (chunk: string) => void) => {
    if (!stdout) return { stdout: "whole output", stderr: "" };
    stdout("part");
    if (over.streamDrops) throw new Error("socket closed");
    return undefined;
  };
  const sandbox = {
    id: "sbx-1",
    fs: {
      uploadFile: async (bytes: Buffer, path: string, timeout?: number) => {
        files.set(path, String(bytes));
        uploadLimits.set(path, timeout);
      },
      downloadFile: async () => {
        if (over.imageUser instanceof Error) throw over.imageUser;
        return Buffer.from(over.imageUser ?? "root");
      },
      deleteFile: async (path: string) => void files.delete(path),
    },
    process: {
      createSession: () => over.slowSession ?? Promise.resolve(),
      executeSessionCommand: async (_s: string, { command }: { command: string }) => {
        commands.push(command);
        return { cmdId: "cmd" };
      },
      getSessionCommand: async () => ({ exitCode: over.exitCode ? over.exitCode() : 0 }),
      getSessionCommandLogs: logs,
      deleteSession: async () => void calls.push("end session"),
    },
    updateNetworkSettings: async (settings: unknown) => {
      if (over.refuseNetwork) throw new Error("not allowed on this tier");
      calls.push(`network ${JSON.stringify(settings)}`);
    },
    delete: async () => void calls.push("delete sandbox"),
  };
  const client = {
    create: async (
      params: Record<string, unknown>,
      options: Parameters<NonNullable<typeof over.create>>[0],
    ) => {
      calls.push("create");
      created.push(params);
      await over.create?.(options);
      return sandbox;
    },
    [Symbol.asyncDispose]: async () => void calls.push("dispose"),
    get: async () => ({ ...sandbox, errorReason: "401 Unauthorized" }),
  } as unknown as Daytona;
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    if (!String(url).includes("/docker-registry")) return new Response("", { status: 404 });
    calls.push(`${init.method} registry`);
    return init.method === "POST"
      ? Response.json({ id: "reg-1", sent: init.body })
      : new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const start = (
    network: NetworkPolicy = { mode: "public" },
    from = source,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) =>
    createDaytonaTaskEnvDriver({
      clientFactory: () => client,
      fetch: fetchFn,
      pollMs: 1,
    }).start({
      source: from,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      network,
      env: { DAYTONA_API_KEY: "k" },
      ...(signal ? { signal } : {}),
    });
  return { start, calls, files, created, commands, uploadLimits };
}

test("the task's image is pulled with a login that lasts only for the build", async () => {
  const daytona = fakeDaytona();
  await daytona.start(SITES);
  expect(daytona.calls).toEqual(["POST registry", "create", "DELETE registry"]);
  expect(daytona.created[0]).toMatchObject({
    user: "root",
    resources: { cpu: 4, memory: 8, disk: 20 },
    networkBlockAll: false,
    domainAllowList: "gw.test",
    ephemeral: true,
    autoStopInterval: 0,
    ttlMinutes: 125,
  });
  expect(JSON.stringify(daytona.created)).not.toContain(LOGIN.password);

  const failing = fakeDaytona({
    create: (options) => {
      options.onSnapshotCreateLogs?.("Step 1/2 : FROM reg.test/tasks/one");
      options.onSnapshotCreateLogs?.("unauthorized: login required");
      throw new Error("Sandbox failed to start with status: build_failed");
    },
  });
  await expect(failing.start()).rejects.toThrow(
    /build_failed\n401 Unauthorized\n[\s\S]*unauthorized: login required/,
  );
  // Daytona would keep each failed sandbox, and answer the same Dockerfile with the same failure.
  expect(failing.calls.slice(-3)).toEqual(["delete sandbox", "DELETE registry", "dispose"]);
  const dockerfiles = failing.created.map(
    ({ image }) => (image as { dockerfile: string }).dockerfile,
  );
  expect(new Set(dockerfiles).size).toBe(2);
  // An image that ends as another user would run every command as it.
  expect(dockerfiles[0]?.trimEnd()).toEndWith("USER root");
  expect(dockerfiles[0]).not.toContain("LABEL");
  expect(dockerfiles[1]).toContain(new Date().toISOString().slice(0, 10));
});

test("a write gives up in five minutes, not the SDK's thirty", async () => {
  const daytona = fakeDaytona();
  const env = await daytona.start();
  await env.writeFile("/tmp/archive.tar.gz", "bytes");
  expect(daytona.uploadLimits.get("/tmp/archive.tar.gz")).toBe(300);
});

test("every network policy is enforced, at the start and on a running sandbox", async () => {
  expect(daytonaNetwork({ mode: "no-network" })).toEqual({ networkBlockAll: true });
  // An allowlist of nothing is no network, never an open one.
  expect(daytonaNetwork({ mode: "allowlist", allowedHosts: [] })).toEqual({
    networkBlockAll: true,
  });
  const daytona = fakeDaytona();
  const env = await daytona.start();
  await env.setNetworkPolicy?.(SITES);
  await env.setNetworkPolicy?.({ mode: "no-network" });
  await env.setNetworkPolicy?.({ mode: "public" });
  // Each update clears the lists the one before it left.
  expect(daytona.calls.slice(-3)).toEqual([
    'network {"networkBlockAll":false,"networkAllowList":"","domainAllowList":"gw.test"}',
    'network {"networkBlockAll":true,"networkAllowList":"","domainAllowList":""}',
    'network {"networkBlockAll":false,"networkAllowList":"","domainAllowList":""}',
  ]);
  const refused = await fakeDaytona({ refuseNetwork: true }).start();
  await expect(refused.setNetworkPolicy?.(SITES)).rejects.toThrow("Accounts below Tier 3 can't");
});

test("a command's script and secrets stay off the command line, and it runs as the user it names", async () => {
  const daytona = fakeDaytona({ exitCode: () => 3 });
  const env = await daytona.start(undefined, { ...source, workdir: "/app" });
  const seen: string[] = [];
  const result = await env.exec("solve it", {
    user: "agent",
    env: { TOKEN: "trial-key" },
    onOutput: (_stream, chunk) => seen.push(chunk),
  });
  expect(result).toEqual({ stdout: "part", stderr: "", exitCode: 3 });
  expect(seen).toEqual(["part"]);
  expect(daytona.commands[0]).not.toContain("trial-key");
  expect(daytona.commands[0]).toContain("su -s /bin/bash");
  const [script = ""] = daytona.files.values();
  expect(script).toContain("trial-key");
  expect(script).toContain("cd '/app'");
  expect(daytona.calls).not.toContain("end session");
});

test("a command that names no user runs as the image's own, or the task's", async () => {
  const daytona = fakeDaytona({ imageUser: "agent\n" });
  const env = await daytona.start();
  await env.exec("solve it");
  await env.exec("set up", { user: "root" });
  await (await daytona.start(undefined, { ...source, defaultUser: "root" })).exec("solve it");
  expect(daytona.commands[0]).toMatch(/id -nu \W*agent\W/);
  for (const command of daytona.commands.slice(1)) expect(command).not.toContain("su -s");

  const unreadable = fakeDaytona({ imageUser: new Error("not found") });
  await expect(unreadable.start()).rejects.toThrow("which user");
  expect(unreadable.calls).toContain("delete sandbox");
});

test("a dropped output stream is read again whole", async () => {
  const env = await fakeDaytona({ streamDrops: true }).start();
  expect((await env.exec("solve")).stdout).toBe("whole output");
});

test("a command that runs out of time, or is cancelled, is ended", async () => {
  const daytona = fakeDaytona({ exitCode: () => undefined });
  const env = await daytona.start();
  await expect(env.exec("hang", { timeoutMs: 30 })).rejects.toMatchObject({ name: "TimeoutError" });
  const stopped = env.exec("hang", { signal: AbortSignal.timeout(30), timeoutMs: 60_000 });
  await expect(stopped).rejects.toThrow();
  expect(daytona.calls).toContain("end session");
  expect(daytona.files.size).toBe(0);

  // Cancelled while it was starting: it never starts, and its session is ended at once and again when it exists.
  let open = () => {};
  const slow = fakeDaytona({ slowSession: new Promise((resolve) => (open = resolve)) });
  const late = (await slow.start()).exec("solve", { timeoutMs: 20 });
  setTimeout(() => open(), 60);
  await expect(late).rejects.toMatchObject({ name: "TimeoutError" });
  expect(slow.commands).toEqual([]);
  expect(slow.calls.filter((call) => call === "end session")).toHaveLength(2);
  expect(slow.files.size).toBe(0);
});

test("a build that is cancelled is reported as cancelled, and leaves no sandbox", async () => {
  const cancel = new AbortController();
  let finish = () => {};
  const daytona = fakeDaytona({
    create: (options) => {
      options.onSnapshotCreateLogs?.("Step 1/2");
      cancel.abort(new Error("trial cancelled"));
      return new Promise<void>((resolve) => (finish = resolve));
    },
  });
  await expect(daytona.start(undefined, source, cancel.signal)).rejects.toThrow(
    /^trial cancelled$/,
  );
  finish();
  await Bun.sleep(5);
  expect(daytona.calls.at(-1)).toBe("delete sandbox");
});

test("a long trial gets its full deadline rounded up plus cleanup time", async () => {
  const daytona = fakeDaytona();
  await daytona.start(SITES, source, undefined, 300 * 60_000 + 1);
  expect(daytona.created[0]).toMatchObject({
    ttlMinutes: 306,
    autoStopInterval: 0,
    ephemeral: true,
  });
});

test("a full account releases the registry and hands back capacity immediately", async () => {
  for (const error of [
    new Error("Total CPU limit exceeded. Maximum allowed: 100"),
    new Error("Total memory limit exceeded. Maximum allowed: 500 GiB"),
    new Error("Total disk quota exhausted"),
    new DaytonaRateLimitError("Slow down"),
  ]) {
    const busy = fakeDaytona({
      create: () => {
        throw error;
      },
    });
    await expect(busy.start()).rejects.toBeInstanceOf(SandboxCapacityError);
    expect(busy.created).toHaveLength(1);
    expect(busy.calls.slice(-2)).toEqual(["DELETE registry", "dispose"]);
  }
});

test("per-sandbox limits are permanent failures", async () => {
  const large = fakeDaytona({
    create: () => {
      throw new Error("Disk request 20GB exceeds maximum allowed per sandbox (10GB)");
    },
  });
  await expect(large.start()).rejects.toThrow("exceeds maximum allowed per sandbox");
  expect(large.calls.filter((call) => call === "create")).toHaveLength(1);
});
