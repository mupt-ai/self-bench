import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createGzip } from "node:zlib";
import { extract, pack } from "tar-stream";

const TASK_TOML = /^(?:\.\/)?(?:harbor-task\/)?task\.toml$/;

/**
 * Streams the task bundle in `body` with its task.toml passed through `edit`, every other entry as
 * it is. Its large entries are archives of their own, so it is compressed lightly.
 */
export function rewriteTaskToml(body: Readable, edit: (text: string) => string): Readable {
  const input = extract();
  const output = pack();
  const compressed = createGzip({ level: constants.Z_BEST_SPEED });
  const failed = (error: unknown) => {
    const cause = error instanceof Error ? error : new Error(String(error));
    input.destroy(cause);
    output.destroy(cause);
    compressed.destroy(cause);
  };
  const copy = async () => {
    for await (const entry of input) {
      const { header } = entry;
      if (header.type === "file" && TASK_TOML.test(header.name)) {
        const chunks: Buffer[] = [];
        for await (const chunk of entry) chunks.push(chunk as Buffer);
        const bytes = Buffer.from(edit(Buffer.concat(chunks).toString("utf8")));
        output.entry({ ...header, size: bytes.length }, bytes);
        continue;
      }
      if (header.type !== "file") {
        output.entry(header);
        entry.resume();
        continue;
      }
      await pipeline(entry, output.entry(header));
    }
    output.finalize();
  };
  pipeline(body, createGunzip(), input).catch(failed);
  pipeline(output, compressed).catch(failed);
  copy().catch(failed);
  return compressed;
}
