import type { Readable } from "node:stream";
import type { ArtifactRef } from "../contracts/index.js";
import type { EvaluationStore } from "../db/evaluations.js";

export interface ArtifactEntry {
  readonly key: string;
  readonly sizeBytes: number;
  readonly updatedAt?: string;
}

export interface ArtifactStore {
  put(key: string, value: Uint8Array, contentType: string): Promise<ArtifactRef>;
  putFile(key: string, sourcePath: string, contentType: string): Promise<ArtifactRef>;
  get(reference: ArtifactRef): Promise<Uint8Array>;
  openRead(reference: ArtifactRef): Promise<Readable>;
  getByKey(key: string): Promise<Uint8Array | undefined>;
  /** A time-limited URL a sandbox can GET the artifact from, when the backend supports it. */
  signedReadUrl?(reference: ArtifactRef, ttlMs: number): Promise<string | undefined>;
  /**
   * A time-limited URL a sandbox can PUT one new object to, with the headers it must send. The
   * object can be created only once and records the declared SHA-256, which reads verify.
   */
  signedWriteUrl?(key: string, upload: ArtifactUpload, ttlMs: number): Promise<SignedUpload>;
  /** Where the object at `key` is and what it holds; undefined when it does not exist. */
  stat(key: string): Promise<Omit<ArtifactRef, "contentType"> | undefined>;
  openReadByKey(key: string, options?: { readonly start?: number }): Promise<Readable | undefined>;
  list(prefix: string): Promise<ArtifactEntry[]>;
  /**
   * The names of the folders directly under `prefix`, without what they hold: far less to read
   * than `list` when only the names matter.
   */
  folders(prefix: string): Promise<string[]>;
  /**
   * Copies the object at `from` to the new key `to`, inside the store. An identical object already
   * at `to` is fine; a different one is an error.
   */
  copy(from: string, to: string): Promise<Omit<ArtifactRef, "contentType">>;
  /** Deletes the object at `key`; one already gone is fine. */
  delete(key: string): Promise<void>;
  /** Postgres evaluation store paired with this artifact store when a database is present. */
  readonly evaluations?: EvaluationStore;
}

export interface ArtifactUpload {
  readonly sha256: string;
  readonly contentType: string;
}

export interface SignedUpload {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}
