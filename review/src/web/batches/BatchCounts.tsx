import type { Dispatch, SetStateAction } from "react";
import { MAX_CANDIDATES_PER_RUN } from "../../../../src/contracts/config/execution-limits";
import { FEATURE_TIER_PRS } from "../../../../src/contracts/feature-tiers";
import { InfoTooltip } from "../primitives/tooltip";
import { fieldStyles, Input } from "../primitives/ui";
import type { CandidateCounts } from "./batch-api";

const TOTAL = `1–${MAX_CANDIDATES_PER_RUN} candidates total.`;
const FEATURE_TIERS = `A feature's tier is how many PRs built it: easy ${FEATURE_TIER_PRS.easy}, medium ${FEATURE_TIER_PRS.medium}, hard ${FEATURE_TIER_PRS.hard}.`;

export function BatchCounts({
  features,
  counts,
  disabled,
  onChange,
}: {
  features: boolean;
  counts: CandidateCounts;
  disabled: boolean;
  onChange: Dispatch<SetStateAction<CandidateCounts>>;
}) {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0" aria-label="Candidates">
      <legend className="mb-4 flex items-center gap-1.5 text-sm font-medium">
        Candidates
        <InfoTooltip label={features ? `${TOTAL} ${FEATURE_TIERS}` : TOTAL} />
      </legend>
      <div className="grid grid-cols-3 gap-3">
        {(
          [
            { tier: "easy", label: "Easy" },
            { tier: "medium", label: "Medium" },
            { tier: "hard", label: "Hard" },
          ] as const
        ).map(({ tier, label }) => (
          <label key={tier} htmlFor={`batch-${tier}`} className={fieldStyles}>
            {label}
            <Input
              id={`batch-${tier}`}
              aria-label={`${label} Candidates`}
              type="number"
              min="0"
              max={MAX_CANDIDATES_PER_RUN}
              step="1"
              required
              value={Number.isNaN(counts[tier]) ? "" : counts[tier]}
              disabled={disabled}
              onChange={(event) =>
                onChange((current) => ({
                  ...current,
                  [tier]: event.target.valueAsNumber,
                }))
              }
            />
          </label>
        ))}
      </div>
    </fieldset>
  );
}
