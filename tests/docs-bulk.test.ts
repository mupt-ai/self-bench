import { expect, test } from "bun:test";
import { selectDocs } from "../src/api/cli/docs-picker.js";
import { consumerScenario } from "../src/api/docs-checks.js";
import { docsChoices, docsSnapshots } from "../src/api/docs-snapshots.js";
import { docsPaths } from "../src/contracts/docs-checks.js";
import { passages, readSelection } from "../src/generation/suggestions/ingest.js";
import { scenarioRequestSchema } from "../src/generation/tasks/scenario-start.js";

test("whole tree and bulk CLI picks carry all 1,200 files into manual generation and bounded sandbox batches", async () => {
  const tree = Array.from({ length: 1200 }, (_, i) => ({
    path: `packages/sdk/docs/guide-${i}.md`,
    mode: "100644",
    sha: i.toString(16).padStart(40, "0"),
    size: 500,
  }));
  let reads = 0;
  const read = async (p: string) => {
    if (p.startsWith("git/trees")) return { tree, truncated: false };
    reads++;
    const i = Number.parseInt(p.slice(10), 16);
    return {
      encoding: "base64",
      content: Buffer.from(i === 1 ? "\0".repeat(500) : `file-${i}. `.padEnd(500, "x")).toString(
        "base64",
      ),
    };
  };
  const choices = await docsChoices(read, "main");
  expect(choices).toContain("packages/sdk/docs/");
  expect(reads).toBe(0);
  const paths = await selectDocs(
    { width: 90, keys: async () => "guide-\x01\r", render() {} },
    choices,
  );
  expect(docsPaths(paths)).toHaveLength(1200);
  const [snapshot] = await docsSnapshots(read, "main", docsPaths(paths));
  if (!snapshot) throw Error("No snapshot");
  expect(snapshot.fileCount).toBe(1200);
  expect(reads).toBe(1200);
  expect(await docsSnapshots(read, "main", ["packages/sdk/docs"])).toEqual([snapshot]);
  const scenario = scenarioRequestSchema.parse(
    consumerScenario("acme/sdk", paths, "Send a message", snapshot),
  );
  expect(scenario.attachments[0]?.content).toEqual(snapshot.archive);
  const { files, text } = await readSelection(Buffer.from(snapshot.archive, "base64"));
  expect(files).toBe(1200);
  expect(text.length).toBe(1199);
  const { batches, sampled } = passages(text);
  expect(sampled).toBe(1199);
  expect(batches).toHaveLength(8);
  expect(batches.every((x) => x.length <= 32000)).toBe(true);
  expect(batches.at(-1)).toContain("file-1199.");
  expect(batches.join("").match(/file-\d+\./g)).toHaveLength(1199);
  await expect(docsSnapshots(read, "main", ["packages/sdk/docs", "missing"])).rejects.toThrow(
    "missing",
  );
  expect(() => docsPaths(Array.from({ length: 4097 }, (_, i) => String(i)).join(","))).toThrow(
    "4,096",
  );
});
