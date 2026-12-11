import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { loadConfig } from "../src/contracts/config/index.js";
import { assertHostSafeTask } from "../src/harnesses/harbor/task-safety.js";
import { keepGatewaysFresh } from "../src/model-gateways/catalog.js";
import { temporalTlsConfig } from "../src/temporal/connection.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Temporal TLS and mTLS configuration", () => {
  test("defaults to plaintext for self-hosted OSS Temporal and supports boolean TLS", async () => {
    const plain = loadConfig({});
    expect(plain.temporal.tls).toBe(false);
    expect(plain.temporal.tlsOptions).toBeUndefined();
    expect(await temporalTlsConfig(plain.temporal)).toBe(false);

    const tlsOnly = loadConfig({ SELFBENCH_TEMPORAL_TLS: "true" });
    expect(tlsOnly.temporal.tls).toBe(true);
    expect(await temporalTlsConfig(tlsOnly.temporal)).toBe(true);
  });

  test("loads private CA, mTLS client cert pair, and SNI server name from files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "selfbench-tls-"));
    roots.push(dir);
    const caPath = join(dir, "ca.pem");
    const certPath = join(dir, "client.crt");
    const keyPath = join(dir, "client.key");
    await writeFile(caPath, "CA-PEM");
    await writeFile(certPath, "CERT-PEM");
    await writeFile(keyPath, "KEY-PEM");

    const config = loadConfig({
      SELFBENCH_TEMPORAL_TLS_CA_FILE: caPath,
      SELFBENCH_TEMPORAL_TLS_CERT_FILE: certPath,
      SELFBENCH_TEMPORAL_TLS_KEY_FILE: keyPath,
      SELFBENCH_TEMPORAL_TLS_SERVER_NAME: "temporal.internal",
    });
    expect(config.temporal.tls).toBe(true);
    const tls = await temporalTlsConfig(config.temporal);
    expect(typeof tls).toBe("object");
    if (typeof tls !== "object") throw new Error("expected TLSConfig object");
    expect(Buffer.from(tls.serverRootCACertificate ?? []).toString("utf8")).toBe("CA-PEM");
    expect(Buffer.from(tls.clientCertPair?.crt ?? []).toString("utf8")).toBe("CERT-PEM");
    expect(Buffer.from(tls.clientCertPair?.key ?? []).toString("utf8")).toBe("KEY-PEM");
    expect(tls.serverNameOverride).toBe("temporal.internal");
  });

  test("rejects incomplete mTLS cert pairs and contradictory TLS disable", () => {
    expect(() => loadConfig({ SELFBENCH_TEMPORAL_TLS_CERT_FILE: "/tmp/client.crt" })).toThrow(
      "must be set together",
    );
    expect(() => loadConfig({ SELFBENCH_TEMPORAL_TLS_KEY_FILE: "/tmp/client.key" })).toThrow(
      "must be set together",
    );
    expect(() =>
      loadConfig({
        SELFBENCH_TEMPORAL_TLS: "false",
        SELFBENCH_TEMPORAL_TLS_CA_FILE: "/tmp/ca.pem",
      }),
    ).toThrow("cannot be false when Temporal TLS certificate options are set");
  });
});

describe("offline gateway catalog mode", () => {
  test("skips remote gateway catalog fetches when SELFBENCH_OFFLINE_CATALOG is true", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls += 1;
      throw new Error("unexpected outbound network fetch");
    }) as unknown as typeof fetch;
    try {
      const handle = keepGatewaysFresh({ SELFBENCH_OFFLINE_CATALOG: "true" });
      await handle.ready;
      handle.stop();
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(() => keepGatewaysFresh({ SELFBENCH_OFFLINE_CATALOG: "yes" })).toThrow(
      'SELFBENCH_OFFLINE_CATALOG must be "true" or "false"',
    );
  });
});

describe("extra greenfield package registry hosts", () => {
  test("appends operator mirrors only to greenfield tasks and rejects invalid hosts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "selfbench-hosts-"));
    roots.push(dir);
    const taskToml = join(dir, "task.toml");
    await writeFile(taskToml, "[metadata]\ngreenfield = true\n");

    await assertHostSafeTask(
      dir,
      { SELFBENCH_EXTRA_PACKAGE_HOSTS: " Artifactory.Internal , pypi.internal , pypi.internal " },
      600,
    );
    const greenfield = parse(await readFile(taskToml, "utf8")) as {
      agent?: { allowed_hosts?: string[] };
    };
    expect(greenfield.agent?.allowed_hosts).toContain("artifactory.internal");
    expect(greenfield.agent?.allowed_hosts).toContain("pypi.internal");
    expect(
      greenfield.agent?.allowed_hosts?.filter((host) => host === "pypi.internal"),
    ).toHaveLength(1);

    // Non-greenfield tasks keep an empty allowlist regardless of SELFBENCH_EXTRA_PACKAGE_HOSTS.
    await writeFile(taskToml, "[metadata]\ngreenfield = false\n");
    await assertHostSafeTask(dir, { SELFBENCH_EXTRA_PACKAGE_HOSTS: "artifactory.internal" }, 600);
    const regular = parse(await readFile(taskToml, "utf8")) as {
      agent?: { allowed_hosts?: string[] };
    };
    expect(regular.agent?.allowed_hosts).toEqual([]);

    // Worker process.env applies even when credentialExecution strips harborEnv to minimal keys.
    const previousExtra = process.env.SELFBENCH_EXTRA_PACKAGE_HOSTS;
    process.env.SELFBENCH_EXTRA_PACKAGE_HOSTS = "codeartifact.internal";
    try {
      await writeFile(taskToml, "[metadata]\ngreenfield = true\n");
      await assertHostSafeTask(dir, { PATH: "/usr/bin", HOME: "/tmp" }, 600);
      const fromWorkerEnv = parse(await readFile(taskToml, "utf8")) as {
        agent?: { allowed_hosts?: string[] };
      };
      expect(fromWorkerEnv.agent?.allowed_hosts).toContain("codeartifact.internal");
    } finally {
      if (previousExtra === undefined) delete process.env.SELFBENCH_EXTRA_PACKAGE_HOSTS;
      else process.env.SELFBENCH_EXTRA_PACKAGE_HOSTS = previousExtra;
    }

    await writeFile(taskToml, "[metadata]\ngreenfield = true\n");
    await expect(
      assertHostSafeTask(
        dir,
        { SELFBENCH_EXTRA_PACKAGE_HOSTS: "https://artifactory.internal/npm" },
        600,
      ),
    ).rejects.toThrow("invalid hostname in SELFBENCH_EXTRA_PACKAGE_HOSTS");
  });
});
