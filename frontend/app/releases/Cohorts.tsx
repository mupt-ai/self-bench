import { InfoTooltip } from "../../shared/ui/tooltip";
import type { Choice } from "./publish-choice";

/** Shown once the approved tasks differ from the published ones: which to score on. */
export function Cohorts({
  published,
  approved,
  value,
  disabled,
  onChange,
}: {
  published: number;
  approved: number;
  value: Choice["cohort"];
  disabled: boolean;
  onChange(next: Choice["cohort"]): void;
}) {
  const options = [
    { id: "published" as const, label: `Published Tasks (${published})` },
    { id: "current" as const, label: `All Approved Tasks (${approved})` },
  ];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <InfoTooltip label="The approved tasks have changed since you published. Scoring on all approved tasks gives every ticked setting its new score." />
      <fieldset aria-label="Scoring Tasks" className="flex flex-wrap gap-1.5 border-0 p-0">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={value === option.id}
            disabled={disabled}
            onClick={() => onChange(option.id)}
            className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40 ${
              value === option.id
                ? "border-foreground bg-foreground text-background"
                : "border-input bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground"
            }`}
          >
            {option.label}
          </button>
        ))}
      </fieldset>
    </div>
  );
}
