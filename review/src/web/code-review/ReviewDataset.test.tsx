import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Decide } from "./BatchDecisions";

test("dataset candidates need an explicit decision and show escaped evidence and bot provenance", () => {
  const html = renderToStaticMarkup(
    <Decide
      cases={[
        {
          id: "v1",
          repository: "company/project",
          baseSha: "old",
          headSha: "reviewed",
          source: "comment",
          pullNumber: 31,
          confidence: "medium",
          provenance: [
            {
              method: "replacement",
              fixSha: "later",
              fixPullNumber: 31,
              reviewer: { type: "Bot", login: "example[bot]" },
            },
          ],
          bugs: [
            {
              id: "bug",
              path: "app.ts",
              line: 7,
              mechanism: "empty list",
              impact: "crash",
              evidence: "<script>hello</script>",
            },
          ],
        },
      ]}
      submit={() => {}}
      discard={async () => {}}
    />,
  );
  expect(html).toContain("example[bot]");
  expect(html).toContain("app.ts:7");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Save Decisions \(0 Approved\)/);
});
