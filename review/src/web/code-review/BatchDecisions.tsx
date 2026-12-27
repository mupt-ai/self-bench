import { useState } from "react";
import type { ReviewCase } from "../../../../src/code-review/history";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Button, Notice, Select } from "../primitives/ui";
import { CaseEvidence } from "./CaseRow";

export function Decide({
  cases,
  busy,
  submit,
  discard,
}: {
  cases: ReviewCase[];
  busy?: boolean;
  submit: (decision: { accept: string[]; reject: string[] }) => void;
  discard: () => Promise<void>;
}) {
  const [choices, choose] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  if (!cases.length)
    return (
      <Notice tone="info" className="mb-4">
        The person who started this batch can approve its tasks.
      </Notice>
    );
  const ids = (choice: string) => cases.filter((c) => choices[c.id] === choice).map((c) => c.id);
  const accept = ids("accept");
  const reject = ids("reject");
  return (
    <section className="panel mb-4 min-w-0 text-sm" aria-label="Batch Decisions">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h2 className="text-base font-medium">Approve Tasks</h2>
        <span role="status" className="text-muted-foreground">
          {accept.length + reject.length} of {cases.length} decided
        </span>
      </div>
      {cases.map((entry) => (
        <article className="border-t border-border" key={entry.id}>
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <h3 className="font-medium">PR #{entry.pullNumber}</h3>
              <span className="text-muted-foreground">
                {entry.bugs.length} Verified {entry.bugs.length === 1 ? "Bug" : "Bugs"}
              </span>
            </div>
            <Select
              aria-label={`Decision for PR #${entry.pullNumber} at ${entry.headSha.slice(0, 8)}`}
              disabled={busy}
              value={choices[entry.id] ?? ""}
              onChange={(e) => choose({ ...choices, [entry.id]: e.target.value })}
            >
              <option value="">Choose a Decision</option>
              <option value="accept">Approve</option>
              <option value="reject">Exclude</option>
            </Select>
          </div>
          <details>
            <summary className="cursor-pointer px-4 pb-3">View Evidence</summary>
            <CaseEvidence entry={entry} />
          </details>
        </article>
      ))}
      <div className="flex flex-wrap items-center gap-2 border-t border-border p-4">
        <Button
          size="small"
          variant="primary"
          disabled={busy || accept.length + reject.length !== cases.length}
          onClick={() => submit({ accept, reject })}
        >
          Save Decisions ({accept.length} Approved)
        </Button>
        <Button size="small" disabled={busy} onClick={() => setConfirming(true)}>
          Discard Batch
        </Button>
      </div>
      {confirming && (
        <ConfirmDialog
          title="Discard Batch"
          confirmLabel="Discard Batch"
          busyLabel="Discarding…"
          failure="Could not discard the batch."
          onClose={() => setConfirming(false)}
          onConfirm={discard}
        >
          Discard all proposed tasks in this batch. This won't affect tasks you've already approved
          or undo model charges.
        </ConfirmDialog>
      )}
    </section>
  );
}
