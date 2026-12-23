import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { E2B } from "e2b";
import type { ModalClient } from "modal";
import { templateLease } from "../../src/sandbox/capacity.js";
import {
  createE2BTaskEnvDriver,
  createModalTaskEnvDriver,
  e2bTemplateName,
  imageEnv,
  imageParts,
  parseTaskDockerfile,
  profileScript,
  registryLoginFromEnv,
  translateE2BPlanError,
  translateModalDockerfile,
  vercelNetworkPolicy,
} from "../../src/sandbox/task-env/index.js";
import { MemoryRecords } from "../support/evaluation-vault.js";

describe("native task-env helpers", () => {
  test("parses OCI image references and registry logins", () => {
    expect(imageParts("ubuntu:24.04")).toEqual({
      host: "registry-1.docker.io",
      repository: "library/ubuntu",
      reference: "24.04",
    });
    expect(imageParts("ghcr.io/org/app@sha256:abc")).toEqual({
      host: "ghcr.io",
      repository: "org/app",
      reference: "sha256:abc",
    });
    expect(
      registryLoginFromEnv(
        {
          SELFBENCH_REGISTRY_HOST: "api.selfbench.dev",
          SELFBENCH_REGISTRY_USERNAME: "selfbench",
          SELFBENCH_REGISTRY_PASSWORD: "grant",
        },
        "api.selfbench.dev/org/img:tag",
      ),
    ).toEqual({ host: "api.selfbench.dev", username: "selfbench", password: "grant" });
    expect(
      registryLoginFromEnv(
        {
          SELFBENCH_REGISTRY_HOST: "api.selfbench.dev",
          SELFBENCH_REGISTRY_USERNAME: "selfbench",
          SELFBENCH_REGISTRY_PASSWORD: "grant",
        },
        "ghcr.io/other/img:latest",
      ),
    ).toBeUndefined();
  });

  test("generates profile script from image env without clobbering existing values", () => {
    const vars = imageEnv({ Env: ["PATH=/opt/bin:/usr/bin", "FOO=bar"] });
    expect(vars).toEqual({ PATH: "/opt/bin:/usr/bin", FOO: "bar" });
    const script = profileScript(vars);
    expect(script).toContain('export FOO="${FOO-bar}"');
    expect(script).toContain("export PATH='/opt/bin:/usr/bin'${PATH:+:$PATH}");
  });

  test("parses single-stage Dockerfiles and inlines small local COPY files for Modal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-df-"));
    try {
      await writeFile(join(dir, "setup.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
      await writeFile(
        join(dir, "Dockerfile"),
        "FROM ubuntu:24.04\nWORKDIR /app\nENV MODE=test\nCOPY setup.sh /usr/local/bin/setup.sh\nRUN echo done\n",
      );
      const parsed = parseTaskDockerfile(await Bun.file(join(dir, "Dockerfile")).text());
      expect(parsed.baseImage).toBe("ubuntu:24.04");
      expect(parsed.workdir).toBe("/app");
      expect(parsed.env.MODE).toBe("test");

      const translated = await translateModalDockerfile(join(dir, "Dockerfile"), dir);
      expect(translated.baseImage).toBe("ubuntu:24.04");
      expect(translated.deferredCopies).toEqual([]);
      expect(
        translated.commands.some((cmd) => cmd.includes("base64 -d > '/usr/local/bin/setup.sh'")),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("translates E2B plan limits and deterministic template names", async () => {
    const name = await e2bTemplateName({
      dockerImage: "ghcr.io/org/task@sha256:1234",
      contextDir: "/tmp",
      taskName: "org/my.task",
      resources: {},
      buildTimeoutSec: 600,
    });
    expect(name).toMatch(/^org__my-task__[a-f0-9]{12}-sb1$/);
    const hoursErr = translateE2BPlanError(
      new Error("400: timeout cannot be greater than 1 hour"),
    ) as Error;
    expect(hoursErr.message).toContain("allows sandboxes of at most 1 hour");
    const memErr = translateE2BPlanError(
      new Error("400: memory size cannot be greater than 4096 MiB"),
      8192,
    ) as Error;
    expect(memErr.message).toContain("4 GiB");
    expect(memErr.message).toContain("8 GiB");
  });

  test("maps Vercel network policies cleanly", () => {
    expect(vercelNetworkPolicy({ mode: "public" })).toBe("allow-all");
    expect(vercelNetworkPolicy({ mode: "no-network" })).toBe("deny-all");
    expect(vercelNetworkPolicy({ mode: "allowlist", allowedHosts: ["api.openai.com"] })).toEqual({
      allow: { "api.openai.com": [] },
    });
  });

  test("E2B and Modal replace a running sandbox's whole network policy", async () => {
    const updates: unknown[] = [];
    const update = async (params: unknown) => {
      updates.push(params);
    };
    const e2b = createE2BTaskEnvDriver({
      clientFactory: () =>
        ({
          Template: Object.assign(() => ({}), { exists: async () => true }),
          Sandbox: { create: async () => ({ updateNetwork: update }) },
        }) as unknown as E2B,
    });
    const modal = createModalTaskEnvDriver({
      clientFactory: () =>
        ({
          apps: { fromName: async () => ({ appId: "app-1" }) },
          images: { fromRegistry: () => ({ build: async () => ({ imageId: "im-1" }) }) },
          sandboxes: { create: async () => ({ updateNetworkPolicy: update }) },
          close: () => {},
        }) as unknown as ModalClient,
    });
    for (const driver of [e2b, modal]) {
      const env = await driver.start({
        source: {
          dockerImage: "ubuntu:24.04",
          contextDir: "/tmp",
          taskName: "t",
          resources: {},
          buildTimeoutSec: 60,
        },
        network: { mode: "public" },
        env: {},
      });
      await env.setNetworkPolicy?.({ mode: "allowlist", allowedHosts: ["gw.test", "gw.test"] });
      await env.setNetworkPolicy?.({ mode: "no-network" });
      await env.setNetworkPolicy?.({ mode: "public" });
    }
    expect(updates).toEqual([
      { allowOut: ["gw.test"], denyOut: ["0.0.0.0/0"] },
      { denyOut: ["0.0.0.0/0"] },
      {},
      { outboundCidrAllowlist: [], outboundDomainAllowlist: ["gw.test"] },
      { outboundCidrAllowlist: [], outboundDomainAllowlist: [] },
      { outboundCidrAllowlist: ["0.0.0.0/0"], outboundDomainAllowlist: ["*"] },
    ]);
  });

  test("Modal prepareImage retries throttled builds and skips private SelfBench registry images", async () => {
    let attempts = 0;
    const fakeClient = {
      apps: { fromName: async () => ({ appId: "app-1" }) },
      secrets: { fromObject: async () => ({}) },
      images: {
        fromRegistry: () => ({
          dockerfileCommands: () => ({}),
          build: async () => {
            attempts += 1;
            if (attempts < 2) throw new Error("toomanyrequests");
            return { imageId: "im-ready" };
          },
        }),
      },
      close: () => {},
    } as unknown as ModalClient;

    const driver = createModalTaskEnvDriver({
      clientFactory: () => fakeClient,
      retryWaitsMs: [1, 1],
    });
    const skipped = await driver.prepareImage!(
      {
        dockerImage: "api.selfbench.dev/repo/img@sha256:abc",
        contextDir: "/tmp/nonexistent",
        taskName: "t",
        resources: {},
        buildTimeoutSec: 60,
      },
      { SELFBENCH_REGISTRY_HOST: "api.selfbench.dev" },
    );
    expect(skipped).toEqual({ status: "skipped" });

    const built = await driver.prepareImage!(
      {
        dockerImage: "public.ecr.aws/org/img:latest",
        contextDir: "/tmp/nonexistent",
        taskName: "t",
        resources: {},
        buildTimeoutSec: 60,
      },
      {},
    );
    expect(built).toEqual({ status: "built", detail: "im-ready" });
    expect(attempts).toBe(2);
  });

  test("two workers sharing an E2B credential build a cold template only once", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-template-"));
    try {
      await writeFile(join(root, "Dockerfile"), "FROM scratch\n");
      let builds = 0;
      let ready = false;
      const records = new MemoryRecords();
      const client = {
        Template: Object.assign(() => ({ fromDockerfile: () => ({}) }), {
          exists: async () => ready,
          build: async () => {
            builds++;
            await Bun.sleep(30);
            ready = true;
          },
        }),
      } as unknown as E2B;
      const prepare = () =>
        createE2BTaskEnvDriver({
          clientFactory: () => client,
          lease: templateLease(records, 1, "key"),
        }).prepareImage?.(
          { contextDir: root, taskName: "shared", resources: {}, buildTimeoutSec: 60 },
          {},
        );
      const results = await Promise.all([prepare(), prepare()]);
      expect(results.map((r) => r?.status).sort()).toEqual(["built", "exists"]);
      expect(builds).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("E2B prepareImage returns exists for cached template and failed on 400 build error", async () => {
    let exists = true;
    const fakeE2B = {
      Template: Object.assign(
        () => ({
          fromImage: () => ({
            runCmd: () => ({}),
            setUser: () => ({}),
            setWorkdir: () => ({}),
          }),
        }),
        {
          exists: async () => exists,
          build: async () => {
            throw new Error("400: memory size cannot be greater than 4096 MiB");
          },
        },
      ),
    } as unknown as E2B;

    const driver = createE2BTaskEnvDriver({ clientFactory: () => fakeE2B });
    const source = {
      dockerImage: "ubuntu:24.04",
      contextDir: "/tmp",
      taskName: "demo",
      resources: { memoryMb: 8192 },
      buildTimeoutSec: 60,
    };
    expect((await driver.prepareImage!(source, {})).status).toBe("exists");
    exists = false;
    const failed = await driver.prepareImage!(source, {});
    expect(failed.status).toBe("failed");
    expect(failed.detail).toContain("4 GiB");
  });
});
