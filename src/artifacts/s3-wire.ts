import { Readable } from "node:stream";
import {
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ArtifactRef } from "../contracts/index.js";
import { assertSafeKey } from "./common.js";

export interface S3ArtifactStoreOptions {
  readonly bucket: string;
  readonly prefix: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
}

export function createS3Client(options: S3ArtifactStoreOptions): S3Client {
  return new S3Client({
    ...(options.region ? { region: options.region } : {}),
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.forcePathStyle ? { forcePathStyle: true } : {}),
    // Keep presigned PUT URLs and S3-compatible stores free of SDK-only checksum headers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

export function s3ObjectForReference(
  reference: ArtifactRef,
  configuredBucket: string,
  configuredPrefix: string,
): string {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(reference.uri);
  if (!match) throw new Error(`S3 artifact store cannot read ${reference.uri}`);
  const [, bucket, object] = match;
  if (bucket !== configuredBucket || !object) {
    throw new Error(`artifact is outside configured bucket: ${reference.uri}`);
  }
  assertSafeKey(object);
  if (
    configuredPrefix &&
    object !== configuredPrefix &&
    !object.startsWith(`${configuredPrefix}/`)
  ) {
    throw new Error(`artifact is outside configured bucket: ${reference.uri}`);
  }
  return object;
}

export async function* listS3Pages(
  client: S3Client,
  input: { readonly Bucket: string; readonly Prefix: string; readonly Delimiter?: string },
): AsyncGenerator<ListObjectsV2CommandOutput> {
  for (let ContinuationToken: string | undefined; ; ) {
    const page = await client.send(new ListObjectsV2Command({ ...input, ContinuationToken }));
    yield page;
    if (!page.IsTruncated || !page.NextContinuationToken) break;
    ContinuationToken = page.NextContinuationToken;
  }
}

export function expiresInSeconds(ttlMs: number): number {
  return Math.max(1, Math.ceil(ttlMs / 1000));
}

export function encodeCopySource(bucket: string, object: string): string {
  return `${encodeURIComponent(bucket)}/${object.split("/").map(encodeURIComponent).join("/")}`;
}

export async function readS3Body(body: unknown): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  if (typeof body === "object" && "transformToByteArray" in body) {
    return await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
  }
  const chunks: Buffer[] = [];
  for await (const chunk of toNodeReadable(body)) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function toNodeReadable(body: unknown): Readable {
  if (!body) return Readable.from([]);
  if (body instanceof Readable) return body;
  if (typeof body === "object" && "transformToWebStream" in body) {
    return Readable.fromWeb(
      (body as { transformToWebStream(): ReadableStream }).transformToWebStream() as never,
    );
  }
  return Readable.from(body as AsyncIterable<Uint8Array>);
}

function s3ErrorInfo(error: unknown): { name?: string; code?: string; status?: number } {
  if (typeof error !== "object" || error === null) return {};
  const record = error as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return {
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.Code === "string" ? { code: record.Code } : {}),
    ...(typeof record.$metadata?.httpStatusCode === "number"
      ? { status: record.$metadata.httpStatusCode }
      : {}),
  };
}

export function isS3NotFound(error: unknown): boolean {
  const { name, code, status } = s3ErrorInfo(error);
  return status === 404 || name === "NotFound" || name === "NoSuchKey" || code === "NoSuchKey";
}

export function isS3InvalidRange(error: unknown): boolean {
  const { name, code, status } = s3ErrorInfo(error);
  return status === 416 || name === "InvalidRange" || code === "InvalidRange";
}

export function isS3PreconditionFailed(error: unknown): boolean {
  const { name, code, status } = s3ErrorInfo(error);
  return (
    status === 412 ||
    status === 409 ||
    name === "PreconditionFailed" ||
    code === "PreconditionFailed" ||
    code === "ConditionalRequestConflict"
  );
}
