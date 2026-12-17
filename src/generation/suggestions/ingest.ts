import { isUtf8 } from "node:buffer";
import { gunzipSync } from "node:zlib";
import { extract } from "tar-stream";
import {
  MAX_DOC_BYTES,
  MAX_DOC_FILE_BYTES,
  MAX_DOC_FILES,
  safeDocsPath,
} from "../../contracts/docs-checks.js";

// Runs inside the sandbox. Parse the archive as data, never extract to the filesystem.
// Bound the expanded tar (including PAX headers), file count and decoded payload separately.
export async function readSelection(archive: Buffer) {
  const entries = extract();
  const seen = new Set<string>();
  const text: string[] = [];
  let bytes = 0;
  entries.end(gunzipSync(archive, { maxOutputLength: 32 * 1024 * 1024 }));
  for await (const entry of entries) {
    const { name, type, size } = entry.header;
    if (
      type !== "file" ||
      !safeDocsPath(name) ||
      seen.has(name) ||
      seen.size >= MAX_DOC_FILES ||
      size === undefined ||
      size > MAX_DOC_FILE_BYTES ||
      bytes + size > MAX_DOC_BYTES
    )
      throw new Error("Invalid documentation archive");
    bytes += size;
    seen.add(name);
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    if (data.length !== size) throw new Error("Incomplete documentation archive");
    if (data.includes(0) || !isUtf8(data)) continue;
    const body = data.toString().trim();
    if (body) text.push(`${name}\n${body}`);
  }
  return { files: seen.size, text };
}

const BUDGET = 32000;
const MAX_BATCHES = 8;
// Every readable file contributes, including the last. When the corpus exceeds
// the cap, share the allowance fairly, reclaiming unused space from short files.
export function passages(files: string[]) {
  const count = Math.min(
    MAX_BATCHES,
    files.length,
    Math.ceil(files.reduce((sum, s) => sum + s.length + 2, 0) / BUDGET),
  );
  let sampled = 0;
  const batches: string[] = [];
  for (let i = 0; i < count; i++) {
    const batch = files.slice(
      Math.floor((i * files.length) / count),
      Math.floor(((i + 1) * files.length) / count),
    );
    let left = BUDGET;
    const excerpts = Array<string>(batch.length);
    const ordered = batch
      .map((text, index) => ({ text, index }))
      .sort((a, b) => a.text.length - b.text.length);
    for (const [j, { text, index }] of ordered.entries()) {
      const allowance = Math.floor(left / (ordered.length - j)) - 2;
      let excerpt = text;
      if (text.length > allowance) {
        sampled++;
        const [name = ""] = text.split("\n", 1);
        const label = name.slice(-Math.floor(allowance / 3));
        const room = allowance - label.length - 4;
        const body = text.slice(name.length + 1);
        excerpt = `${label}\n${body.length <= room ? body : `${body.slice(0, Math.ceil(room / 2))} … ${body.slice(-Math.floor(room / 2))}`}`;
      }
      excerpts[index] = excerpt;
      left -= excerpt.length + 2;
    }
    batches.push(excerpts.join("\n\n"));
  }
  return { batches, sampled };
}
