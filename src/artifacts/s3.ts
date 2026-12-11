import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ArtifactRef } from "../contracts/index.js";
import { sha256 } from "../lib/hash.js";
import {
  assertSafeKey,
  copyWithDigest,
  verifiedArtifactReadStream,
  verifyArtifact,
} from "./common.js";
import {
  createS3Client,
  encodeCopySource,
  expiresInSeconds,
  isS3InvalidRange,
  isS3NotFound,
  isS3PreconditionFailed,
  listS3Pages,
  readS3Body,
  type S3ArtifactStoreOptions,
  s3ObjectForReference,
  toNodeReadable,
} from "./s3-wire.js";
import type { ArtifactEntry, ArtifactStore, ArtifactUpload, SignedUpload } from "./types.js";

export class S3ArtifactStore implements ArtifactStore {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #prefix: string;

  constructor(options: S3ArtifactStoreOptions) {
    this.#bucket = options.bucket;
    this.#prefix = options.prefix.replace(/^\/+|\/+$/g, "");
    this.#client = createS3Client(options);
  }

  async put(key: string, value: Uint8Array, contentType: string): Promise<ArtifactRef> {
    const object = this.#objectFor(key);
    const digest = sha256(value);
    const command = new PutObjectCommand({
      Bucket: this.#bucket,
      Key: object,
      Body: value,
      ContentType: contentType,
      Metadata: { sha256: digest },
      IfNoneMatch: "*",
    });
    try {
      await this.#client.send(command);
    } catch (error) {
      await this.#assertSameObject(object, error, { sha256: digest, sizeBytes: value.byteLength });
    }
    return { uri: this.#uri(object), sha256: digest, sizeBytes: value.byteLength, contentType };
  }

  async putFile(key: string, sourcePath: string, contentType: string): Promise<ArtifactRef> {
    const object = this.#objectFor(key);
    const snapshotDirectory = await mkdtemp(join(tmpdir(), "selfbench-artifact-"));
    const snapshotPath = join(snapshotDirectory, "upload");
    try {
      const digest = await copyWithDigest(sourcePath, snapshotPath);
      const body = createReadStream(snapshotPath);
      const command = new PutObjectCommand({
        Bucket: this.#bucket,
        Key: object,
        Body: body,
        ContentLength: digest.sizeBytes,
        ContentType: contentType,
        Metadata: { sha256: digest.sha256 },
        IfNoneMatch: "*",
      });
      try {
        try {
          await this.#client.send(command);
        } finally {
          body.destroy();
        }
      } catch (error) {
        await this.#assertSameObject(object, error, digest);
      }
      return { uri: this.#uri(object), ...digest, contentType };
    } finally {
      await rm(snapshotDirectory, { recursive: true, force: true });
    }
  }

  async get(reference: ArtifactRef): Promise<Uint8Array> {
    const Key = this.#objectForReference(reference);
    const { Body } = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key }));
    const value = await readS3Body(Body);
    verifyArtifact(reference, value);
    return value;
  }

  async signedReadUrl(reference: ArtifactRef, ttlMs: number): Promise<string> {
    const Key = this.#objectForReference(reference);
    return await getSignedUrl(this.#client, new GetObjectCommand({ Bucket: this.#bucket, Key }), {
      expiresIn: expiresInSeconds(ttlMs),
    });
  }

  async signedWriteUrl(key: string, upload: ArtifactUpload, ttlMs: number): Promise<SignedUpload> {
    const headers = {
      "content-type": upload.contentType,
      "if-none-match": "*",
      "x-amz-meta-sha256": upload.sha256,
    };
    const command = new PutObjectCommand({
      Bucket: this.#bucket,
      Key: this.#objectFor(key),
      ContentType: upload.contentType,
      Metadata: { sha256: upload.sha256 },
      IfNoneMatch: "*",
    });
    const url = await getSignedUrl(this.#client, command, {
      expiresIn: expiresInSeconds(ttlMs),
      signableHeaders: new Set(Object.keys(headers)),
      unhoistableHeaders: new Set(["x-amz-meta-sha256"]),
    });
    return { url, headers };
  }

  async stat(key: string): Promise<Omit<ArtifactRef, "contentType"> | undefined> {
    const object = this.#objectFor(key);
    const metadata = await this.#headObject(object);
    const digest = metadata?.Metadata?.sha256;
    if (!metadata || typeof digest !== "string") return undefined;
    return {
      uri: this.#uri(object),
      sha256: digest,
      sizeBytes: Number(metadata.ContentLength ?? 0),
    };
  }

  async openRead(reference: ArtifactRef): Promise<Readable> {
    const Key = this.#objectForReference(reference);
    const response = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key }));
    const stream = toNodeReadable(response.Body);
    if (
      Number(response.ContentLength) !== reference.sizeBytes ||
      response.Metadata?.sha256 !== reference.sha256
    ) {
      stream.destroy();
      throw new Error(`artifact integrity check failed: ${reference.uri}`);
    }
    return verifiedArtifactReadStream(reference, stream);
  }

  async getByKey(key: string): Promise<Uint8Array | undefined> {
    try {
      const Key = this.#objectFor(key);
      const { Body } = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key }));
      return await readS3Body(Body);
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      throw error;
    }
  }

  async openReadByKey(
    key: string,
    options: { readonly start?: number } = {},
  ): Promise<Readable | undefined> {
    try {
      const { Body } = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: this.#objectFor(key),
          ...(options.start ? { Range: `bytes=${options.start}-` } : {}),
        }),
      );
      return toNodeReadable(Body);
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      if (options.start && isS3InvalidRange(error)) return Readable.from([]);
      throw error;
    }
  }

  async list(prefix: string): Promise<ArtifactEntry[]> {
    const Prefix = `${this.#objectFor(prefix)}/`;
    const base = this.#prefix ? `${this.#prefix}/` : "";
    const entries: ArtifactEntry[] = [];
    for await (const page of listS3Pages(this.#client, { Bucket: this.#bucket, Prefix })) {
      for (const item of page.Contents ?? []) {
        if (!item.Key?.startsWith(base) || item.Key.endsWith("/")) continue;
        entries.push({
          key: item.Key.slice(base.length),
          sizeBytes: Number(item.Size ?? 0),
          ...(item.LastModified ? { updatedAt: item.LastModified.toISOString() } : {}),
        });
      }
    }
    return entries.sort((left, right) => left.key.localeCompare(right.key));
  }

  async folders(prefix: string): Promise<string[]> {
    const Prefix = `${this.#objectFor(prefix)}/`;
    const names: string[] = [];
    for await (const page of listS3Pages(this.#client, {
      Bucket: this.#bucket,
      Prefix,
      Delimiter: "/",
    })) {
      for (const folder of page.CommonPrefixes ?? []) {
        if (folder.Prefix) names.push(folder.Prefix.slice(Prefix.length, -1));
      }
    }
    return names.sort((left, right) => left.localeCompare(right));
  }

  async copy(from: string, to: string): Promise<Omit<ArtifactRef, "contentType">> {
    const original = await this.stat(from);
    if (!original) throw new Error(`no artifact to copy at ${from}`);
    const existing = await this.stat(to);
    if (existing) {
      if (existing.sha256 === original.sha256 && existing.sizeBytes === original.sizeBytes) {
        return existing;
      }
      throw new Error(`artifact already exists with different contents: ${to}`);
    }
    const command = new CopyObjectCommand({
      Bucket: this.#bucket,
      CopySource: encodeCopySource(this.#bucket, this.#objectFor(from)),
      Key: this.#objectFor(to),
      MetadataDirective: "COPY",
      IfNoneMatch: "*",
    });
    await this.#client.send(command).catch((error: unknown) => {
      if (!isS3PreconditionFailed(error)) throw error;
    });
    const copied = await this.stat(to);
    if (copied?.sha256 !== original.sha256 || copied.sizeBytes !== original.sizeBytes) {
      throw new Error(`artifact already exists with different contents: ${to}`);
    }
    return copied;
  }

  async delete(key: string): Promise<void> {
    const Key = this.#objectFor(key);
    await this.#client
      .send(new DeleteObjectCommand({ Bucket: this.#bucket, Key }))
      .catch((error: unknown) => {
        if (!isS3NotFound(error)) throw error;
      });
  }

  async #headObject(Key: string) {
    return await this.#client
      .send(new HeadObjectCommand({ Bucket: this.#bucket, Key }))
      .catch((error: unknown) => {
        if (isS3NotFound(error)) return undefined;
        throw error;
      });
  }

  /**
   * After a create-only write failed: rethrows `error` unless the object is already there with
   * the same digest (and size, when known), which makes the write a repeat of an earlier one.
   */
  async #assertSameObject(
    object: string,
    error: unknown,
    digest: { readonly sha256: string; readonly sizeBytes?: number },
  ): Promise<void> {
    const metadata = await this.#headObject(object).catch(() => undefined);
    if (!metadata) throw error;
    if (
      metadata.Metadata?.sha256 !== digest.sha256 ||
      (digest.sizeBytes !== undefined && Number(metadata.ContentLength) !== digest.sizeBytes)
    ) {
      throw new Error(`artifact already exists with different contents: ${this.#uri(object)}`);
    }
  }

  #objectForReference(reference: ArtifactRef): string {
    return s3ObjectForReference(reference, this.#bucket, this.#prefix);
  }

  #objectFor(key: string): string {
    assertSafeKey(key);
    return this.#prefix ? `${this.#prefix}/${key}` : key;
  }

  #uri(object: string): string {
    return `s3://${this.#bucket}/${object}`;
  }
}
