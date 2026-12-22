/** Re-mine public nominations. Never pass GitHub credentials to the model process. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateReviewCases, type ReviewCase } from "../../src/code-review/history/index.js";

const rows = readFileSync(new URL("results.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n");
const wave = Number(process.argv[2]);
if (![1, 2, 3].includes(wave)) throw Error("Select wave 1, 2 or 3");
const output: ReviewCase[] = [];
for (const line of rows) {
  const r: Pick<ReviewCase, "repository" | "source" | "id" | "headSha" | "baseSha"> & {
    wave: number;
    proof: ReviewCase["provenance"][number];
    rubricSha256: string;
  } = JSON.parse(line);
  if (r.wave !== wave) continue;
  const { cases, rejected } = await generateReviewCases({
    repository: r.repository,
    source: r.source === "mixed" ? "both" : r.source,
    pullNumbers: [r.proof.fixPullNumber],
    fetchImpl: Object.assign(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.startsWith(`https://api.github.com/repos/${r.repository}/`))
          throw Error("Unexpected public history path");
        return new Response(execFileSync("gh", ["api", url], { maxBuffer: 128 * 1024 * 1024 }));
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const found = cases.find(
    (s) => s.id === r.id && s.baseSha === r.baseSha && s.headSha === r.headSha,
  );
  if (
    found?.bugs.length !== 1 ||
    found.provenance[0]?.fixSha !== r.proof.fixSha ||
    createHash("sha256").update(JSON.stringify(found.bugs[0])).digest("hex") !== r.rubricSha256
  ) {
    throw Error(
      `${r.repository} #${r.proof.fixPullNumber}: ${rejected[0]?.reason ?? "changed history or rubric"}; check historical miner revision`,
    );
  }
  output.push(found);
}
console.log(JSON.stringify(output));
