import { useState } from "react";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, Input } from "../primitives/ui";

const labels = {
  feedback: "Addressed Feedback",
  fix: "Bug Fixes",
  incident: "Linked Regressions",
  frozen: "Selected PRs",
};
export function StartReviewBatch({ start }: { start: (body: unknown) => void }) {
  const [sources, setSources] = useState(["feedback", "fix"]);
  const [numbers, setNumbers] = useState("");
  const [limit, setLimit] = useState("20");
  const [verify, setVerify] = useState(false);
  const frozen = sources.includes("frozen");
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          verify &&
          !window.confirm("Run regression tests from this batch in isolated containers?")
        )
          return;
        start({
          sources,
          ...(frozen
            ? {
                pullNumbers: numbers
                  .trim()
                  .split(/[,\s]+/)
                  .map(Number),
              }
            : {}),
          scanLimit: Number(limit),
          concurrency: 2,
          verify,
        });
      }}
    >
      <div className="flex flex-wrap gap-4 text-sm">
        {Object.entries(labels).map(([source, label]) => (
          <label key={source} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={sources.includes(source)}
              onChange={(e) =>
                setSources(
                  e.target.checked ? [...sources, source] : sources.filter((s) => s !== source),
                )
              }
            />
            {label}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-4">
        {frozen && (
          <label htmlFor="dataset-prs" className={fieldStyles}>
            Selected PR Numbers
            <Input
              id="dataset-prs"
              required
              placeholder="32, 45"
              value={numbers}
              onChange={(e) => setNumbers(e.target.value)}
            />
          </label>
        )}
        <label htmlFor="dataset-limit" className={fieldStyles}>
          PR Limit
          <Input
            id="dataset-limit"
            type="number"
            min={1}
            max={200}
            required
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
        <div className="flex items-center gap-2 py-2 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} />
            Run Regression Tests
          </label>
          <InfoTooltip label="Run repository tests in isolation and include only reproduced regressions." />
        </div>
        <Button type="submit" disabled={!sources.length} variant="primary">
          {verify ? "Start Batch and Run Tests" : "Start Batch"}
        </Button>
      </div>
    </form>
  );
}
