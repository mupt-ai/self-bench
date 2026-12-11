import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/contracts/config/index.js";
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
