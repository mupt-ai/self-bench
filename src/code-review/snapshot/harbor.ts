import { buffer } from "node:stream/consumers";
import { createGzip } from "node:zlib";
import { pack } from "tar-stream";
import type { ReviewBug } from "../grading/index.js";
import type { ReviewSnapshot } from "./index.js";

export async function archive(entries: Iterable<[string, string | Buffer, number?]>) {
  const tar = pack();
  const output = buffer(tar.pipe(createGzip()));
  // Do not queue the entire uncompressed tree behind a slow compressor.
  try {
    for (const [name, body, mode = 0o644] of entries) {
      await new Promise<void>((resolve, reject) =>
        tar.entry({ name, mode, mtime: new Date(0) }, body, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    }
  } catch (error) {
    tar.destroy();
    tar.finalize();
    throw error;
  }
  tar.finalize();
  return output;
}

export function* tree({ files, modes }: ReviewSnapshot): Generator<[string, Buffer, number]> {
  for (const [name, bytes] of files) {
    if (/[\p{Cc}\\]/u.test(name) || name.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p)))
      throw new Error("Unsafe review path");
    // Preserve symlink blob bytes, never create links into other image paths.
    yield [name, bytes, modes.get(name) === "100755" ? 0o755 : 0o644];
  }
}

/** Read-only review evidence. The legacy Harbor verifier is no longer generated. */
export async function reviewTaskFiles(
  seed: ReviewSnapshot["point"] & { bugs: ReviewBug[] },
  snapshot: ReviewSnapshot,
) {
  const evidence = [
    ["environment/review.diff", snapshot.diff],
    ["tests/bugs.json", JSON.stringify(seed.bugs, null, 2)],
  ] as const;
  return evidence.map(([path, text]) => ({ path, text, sizeBytes: Buffer.byteLength(text) }));
}
