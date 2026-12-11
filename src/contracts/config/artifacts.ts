import { z } from "zod";
import { fail } from "../../lib/util.js";

const emptyStringAsUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const optional = z.preprocess(emptyStringAsUndefined, z.string().trim().optional());

export const artifactEnvironmentSchema = z.object({
  SELFBENCH_ARTIFACT_BACKEND: z.enum(["local", "gcs", "s3"]).default("local"),
  SELFBENCH_ARTIFACT_DIR: z.string().default(".selfbench/artifacts"),
  SELFBENCH_GCS_BUCKET: optional,
  SELFBENCH_GCS_PREFIX: z.string().default("selfbench"),
  SELFBENCH_S3_BUCKET: optional,
  SELFBENCH_S3_PREFIX: z.string().default("selfbench"),
  SELFBENCH_S3_REGION: optional,
  SELFBENCH_S3_ENDPOINT: optional,
  SELFBENCH_S3_FORCE_PATH_STYLE: optional,
});

export type ArtifactConfig =
  | { readonly kind: "local"; readonly directory: string }
  | { readonly kind: "gcs"; readonly bucket: string; readonly prefix: string }
  | {
      readonly kind: "s3";
      readonly bucket: string;
      readonly prefix: string;
      readonly region?: string;
      readonly endpoint?: string;
      readonly forcePathStyle?: boolean;
    };

export function artifactConfig(value: z.infer<typeof artifactEnvironmentSchema>): ArtifactConfig {
  switch (value.SELFBENCH_ARTIFACT_BACKEND) {
    case "local":
      return { kind: "local", directory: value.SELFBENCH_ARTIFACT_DIR };
    case "gcs":
      return {
        kind: "gcs",
        bucket: value.SELFBENCH_GCS_BUCKET ?? fail("SELFBENCH_GCS_BUCKET is required for GCS"),
        prefix: value.SELFBENCH_GCS_PREFIX,
      };
    case "s3": {
      const bucket = value.SELFBENCH_S3_BUCKET ?? fail("SELFBENCH_S3_BUCKET is required for S3");
      const prefix = value.SELFBENCH_S3_PREFIX.replace(/^\/+|\/+$/g, "");
      if (prefix) assertSafePrefix(prefix);
      const endpoint = parseS3Endpoint(value.SELFBENCH_S3_ENDPOINT);
      const forcePathStyle = parseBooleanFlag(
        value.SELFBENCH_S3_FORCE_PATH_STYLE,
        "SELFBENCH_S3_FORCE_PATH_STYLE",
      );
      return {
        kind: "s3",
        bucket,
        prefix,
        ...(value.SELFBENCH_S3_REGION ? { region: value.SELFBENCH_S3_REGION } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(forcePathStyle ? { forcePathStyle } : {}),
      };
    }
  }
}

function parseS3Endpoint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail("SELFBENCH_S3_ENDPOINT must be a valid HTTP or HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("SELFBENCH_S3_ENDPOINT must be a valid HTTP or HTTPS URL");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseBooleanFlag(raw: string | undefined, name: string): boolean {
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  fail(`${name} must be "true" or "false"`);
}

function assertSafePrefix(prefix: string): void {
  if (
    prefix.includes("\\") ||
    prefix.includes("\0") ||
    prefix.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    fail(`unsafe artifact key prefix: ${prefix}`);
  }
}
