import { z } from "zod";
import { fail } from "../../lib/util.js";

const emptyStringAsUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const optional = z.preprocess(emptyStringAsUndefined, z.string().trim().optional());

export const temporalEnvironmentSchema = z.object({
  SELFBENCH_TASK_QUEUE: z.string().default("selfbench-dev"),
  SELFBENCH_TEMPORAL_ADDRESS: z.string().default("127.0.0.1:7233"),
  SELFBENCH_TEMPORAL_NAMESPACE: z.string().default("default"),
  SELFBENCH_TEMPORAL_API_KEY: optional,
  SELFBENCH_TEMPORAL_CONNECT: z.enum(["eager", "lazy"]).default("eager"),
  SELFBENCH_TEMPORAL_TLS: z.preprocess(
    emptyStringAsUndefined,
    z.enum(["true", "false"]).optional(),
  ),
  SELFBENCH_TEMPORAL_TLS_CA_FILE: optional,
  SELFBENCH_TEMPORAL_TLS_CERT_FILE: optional,
  SELFBENCH_TEMPORAL_TLS_KEY_FILE: optional,
  SELFBENCH_TEMPORAL_TLS_SERVER_NAME: optional,
});

interface TemporalTlsOptions {
  readonly caFile?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly serverName?: string;
}

export interface TemporalConfig {
  readonly address: string;
  readonly namespace: string;
  readonly apiKey?: string;
  readonly tls: boolean;
  readonly tlsOptions?: TemporalTlsOptions;
  readonly taskQueue: string;
  /** "lazy" defers the API's client connection to first use (login-only dev loops). */
  readonly connect: "eager" | "lazy";
}

export function temporalConfig(value: z.infer<typeof temporalEnvironmentSchema>): TemporalConfig {
  const caFile = value.SELFBENCH_TEMPORAL_TLS_CA_FILE;
  const certFile = value.SELFBENCH_TEMPORAL_TLS_CERT_FILE;
  const keyFile = value.SELFBENCH_TEMPORAL_TLS_KEY_FILE;
  const serverName = value.SELFBENCH_TEMPORAL_TLS_SERVER_NAME;
  if (Boolean(certFile) !== Boolean(keyFile)) {
    fail(
      "SELFBENCH_TEMPORAL_TLS_CERT_FILE and SELFBENCH_TEMPORAL_TLS_KEY_FILE must be set together",
    );
  }
  const hasTlsOptions = Boolean(caFile || certFile || keyFile || serverName);
  if (value.SELFBENCH_TEMPORAL_TLS === "false" && hasTlsOptions) {
    fail("SELFBENCH_TEMPORAL_TLS cannot be false when Temporal TLS certificate options are set");
  }
  const tls = value.SELFBENCH_TEMPORAL_TLS === "true" || hasTlsOptions;
  return {
    address: value.SELFBENCH_TEMPORAL_ADDRESS,
    namespace: value.SELFBENCH_TEMPORAL_NAMESPACE,
    tls,
    ...(hasTlsOptions
      ? {
          tlsOptions: {
            ...(caFile ? { caFile } : {}),
            ...(certFile && keyFile ? { certFile, keyFile } : {}),
            ...(serverName ? { serverName } : {}),
          },
        }
      : {}),
    taskQueue: value.SELFBENCH_TASK_QUEUE,
    connect: value.SELFBENCH_TEMPORAL_CONNECT,
    ...(value.SELFBENCH_TEMPORAL_API_KEY ? { apiKey: value.SELFBENCH_TEMPORAL_API_KEY } : {}),
  };
}
