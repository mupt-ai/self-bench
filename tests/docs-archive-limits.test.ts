import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { MAX_DOC_FILE_BYTES } from "../src/contracts/docs-checks.js";
import { packDocs, validateDocsArchive } from "../src/lib/docs-archive.js";

test("bounds decompression and regular-file contents and preserves an empty PR side", async () => {
  const empty = await packDocs(new Map());
  expect(await validateDocsArchive(empty)).toEqual({ archive: empty, fileCount: 0 });
  for (const files of [
    new Map([["../hidden", Buffer.from("bad")]]),
    new Map([["docs/.git/config", Buffer.from("bad")]]),
    new Map([
      ["docs", Buffer.from("a")],
      ["docs/file", Buffer.from("b")],
    ]),
    new Map([["docs/huge", Buffer.alloc(MAX_DOC_FILE_BYTES + 1)]]),
    new Map(
      Array.from({ length: 13 }, (_, index) => [
        `docs/large-${index}`,
        Buffer.alloc(MAX_DOC_FILE_BYTES),
      ]),
    ),
  ]) {
    await expect(validateDocsArchive(await packDocs(files))).rejects.toThrow(
      "Invalid documentation archive",
    );
  }
  await expect(validateDocsArchive(gzipSync(Buffer.alloc(30 * 1024 * 1024)))).rejects.toThrow(
    "Invalid documentation archive",
  );
}, 10_000);
