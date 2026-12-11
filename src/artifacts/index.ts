import type { SelfBenchConfig } from "../contracts/config/index.js";
import { GcsArtifactStore } from "./gcs.js";
import { LocalArtifactStore } from "./local.js";
import { S3ArtifactStore } from "./s3.js";
import type { ArtifactStore } from "./types.js";

export type { ArtifactStore } from "./types.js";

export function createArtifactStore(config: SelfBenchConfig["artifact"]): ArtifactStore {
  switch (config.kind) {
    case "gcs":
      return new GcsArtifactStore(config.bucket, config.prefix);
    case "s3":
      return new S3ArtifactStore(config);
    case "local":
      return new LocalArtifactStore(config.directory);
  }
}

export { GcsArtifactStore } from "./gcs.js";
export { LocalArtifactStore } from "./local.js";
export { S3ArtifactStore } from "./s3.js";
