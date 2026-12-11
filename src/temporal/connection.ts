import { readFile } from "node:fs/promises";
import { Connection, type TLSConfig } from "@temporalio/client";
import { NativeConnection } from "@temporalio/worker";
import type { SelfBenchConfig } from "../contracts/config/index.js";

/** Resolves Temporal TLS settings, loading optional CA and mTLS client cert PEM files. */
export async function temporalTlsConfig(
  config: Pick<SelfBenchConfig["temporal"], "tls" | "tlsOptions">,
): Promise<boolean | TLSConfig> {
  if (!config.tls) return false;
  const options = config.tlsOptions;
  if (!options) return true;
  const [ca, crt, key] = await Promise.all([
    options.caFile ? readFile(options.caFile) : undefined,
    options.certFile ? readFile(options.certFile) : undefined,
    options.keyFile ? readFile(options.keyFile) : undefined,
  ]);
  return {
    ...(ca ? { serverRootCACertificate: ca } : {}),
    ...(crt && key ? { clientCertPair: { crt, key } } : {}),
    ...(options.serverName ? { serverNameOverride: options.serverName } : {}),
  };
}

export async function connectTemporalClient(
  config: SelfBenchConfig["temporal"],
): Promise<Connection> {
  const options = {
    address: config.address,
    tls: await temporalTlsConfig(config),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  };
  return config.connect === "lazy" ? Connection.lazy(options) : await Connection.connect(options);
}

export async function connectTemporalWorker(
  config: SelfBenchConfig["temporal"],
): Promise<NativeConnection> {
  return await NativeConnection.connect({
    address: config.address,
    tls: await temporalTlsConfig(config),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  });
}
