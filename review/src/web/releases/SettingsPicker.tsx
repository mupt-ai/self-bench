import { Check, Minus } from "lucide-react";
import React from "react";
import type { ThinkingLevel } from "../../../../src/contracts/models";
import { type Harness, harnessLabel } from "../../../../src/gateway/routing";
import { thinkingLabel } from "../evaluation/run-presentation";
import { checkboxStyles, SearchInput } from "../primitives/ui";
import { matchesQuery } from "../primitives/word-search";

/** What a row shows: a release preview's setting, or a configuration the Results chart can plot. */
export interface PickerSetting {
  key: string;
  label: string;
  harness: Harness;
  reasoningLevel?: ThinkingLevel;
  /** How many of `tasks` it has a graded result for. */
  covered: number;
  /** Optional short breakdown shown under coverage (e.g. errors/unpriced counts). */
  coverageNote?: string;
}

/** Model, harness, reasoning, tasks. Provider and sign-in can vary by task. */
const grid =
  "grid grid-cols-[minmax(10rem,1.6fr)_minmax(5.5rem,0.9fr)_minmax(5rem,0.8fr)_4.5rem] items-center gap-x-3";

/** A square box with a blue check; `mixed` shows a dash for a partly ticked group. */
export function Tick({
  id,
  checked,
  mixed = false,
  disabled,
  onChange,
  "aria-label": label,
}: {
  "aria-label"?: string;
  id: string;
  checked: boolean;
  mixed?: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  const Mark = mixed ? Minus : Check;
  return (
    <span className="relative inline-flex size-4 shrink-0 align-middle">
      <input
        type="checkbox"
        id={id}
        aria-label={label}
        aria-checked={mixed ? "mixed" : checked}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className={`${checkboxStyles} aria-[checked=mixed]:border-foreground aria-[checked=mixed]:bg-foreground`}
      />
      <Mark
        aria-hidden="true"
        strokeWidth={3}
        className={`pointer-events-none absolute inset-0 m-auto size-3 text-background ${checked || mixed ? "" : "hidden"}`}
      />
    </span>
  );
}

/** The elbow from a model's checkbox to one of its settings: down, then across. */
function Elbow({ last }: { last: boolean }) {
  return (
    <>
      <span
        aria-hidden="true"
        className={`absolute top-0 left-[23px] w-px bg-foreground/20 ${last ? "h-1/2" : "h-full"}`}
      />
      <span
        aria-hidden="true"
        className="absolute top-1/2 left-[23px] h-px w-[15px] bg-foreground/20"
      />
    </>
  );
}

/** Settings as a table grouped by model, filtered by a search over every column. */
export function SettingsPicker({
  settings,
  tasks,
  ticked,
  query,
  disabled,
  noun = "Settings",
  legend = "Settings to Release",
  onQuery,
  onChange,
}: {
  settings: readonly PickerSetting[];
  /** How many approved tasks there are, for each setting's coverage. */
  tasks: number;
  /** What the rows are called, in the search box and when none match. */
  noun?: "Settings" | "Configurations";
  legend?: string;
  ticked: ReadonlySet<string>;
  query: string;
  disabled: boolean;
  onQuery(query: string): void;
  onChange(next: Set<string>): void;
}) {
  const idBase = React.useId();
  const visible = settings.filter((setting) =>
    matchesQuery(
      [setting.label, harnessLabel(setting.harness), thinkingLabel(setting.reasoningLevel)].join(
        " ",
      ),
      query,
    ),
  );
  const groups = new Map<string, PickerSetting[]>();
  for (const setting of visible)
    groups.set(setting.label, [...(groups.get(setting.label) ?? []), setting]);
  const position = new Map(settings.map((setting, index) => [setting.key, index]));
  const set = (keys: readonly string[], on: boolean) => {
    const next = new Set(ticked);
    for (const key of keys) {
      if (on) next.add(key);
      else next.delete(key);
    }
    onChange(next);
  };

  const row = (setting: PickerSetting, child: { last: boolean } | undefined) => {
    const id = `${idBase}-${position.get(setting.key)}`;
    return (
      <label
        key={setting.key}
        htmlFor={id}
        className={`${grid} relative cursor-pointer py-2.5 pr-4 text-sm text-muted-foreground hover:bg-accent pl-4`}
      >
        {child && <Elbow last={child.last} />}
        <span className={`flex min-w-0 items-center gap-3 ${child ? "pl-7" : ""}`}>
          <Tick
            id={id}
            checked={ticked.has(setting.key)}
            disabled={disabled}
            onChange={(on) => set([setting.key], on)}
          />
          {child ? (
            <span className="sr-only">{setting.label}</span>
          ) : (
            <span className="min-w-0 break-words font-medium text-foreground">{setting.label}</span>
          )}
        </span>
        <span className="min-w-0 break-words">{harnessLabel(setting.harness)}</span>
        <span className="min-w-0 break-words">{thinkingLabel(setting.reasoningLevel)}</span>
        <span className="text-right tabular-nums" title={setting.coverageNote}>
          {setting.covered} / {tasks}
          {setting.coverageNote && (
            <span className="block text-[11px] text-faint">{setting.coverageNote}</span>
          )}
        </span>
      </label>
    );
  };

  return (
    <div className="space-y-2">
      <SearchInput
        placeholder={`Search ${noun}`}
        aria-label={`Search ${noun}`}
        value={query}
        onChange={(event) => onQuery(event.target.value)}
      />
      <fieldset className="panel max-h-[50dvh] min-w-0 overflow-auto">
        <legend className="sr-only">{legend}</legend>
        {/* Shrinks with the dialog down to this width, then scrolls sideways; rows span it all. */}
        <div className="min-w-[32rem]">
          <div
            className={`${grid} sticky top-0 z-10 border-b border-border bg-card py-2 pr-4 pl-4 text-xs font-medium text-faint`}
            aria-hidden="true"
          >
            <span className="pl-7">Model</span>
            <span>Harness</span>
            <span>Reasoning</span>
            <span className="text-right">Tasks</span>
          </div>
          {groups.size === 0 && (
            <p className="px-4 py-3 text-sm text-muted-foreground">
              No {noun.toLowerCase()} match.
            </p>
          )}
          <div className="divide-y divide-border">
            {[...groups].map(([model, members], group) => {
              // A model with one setting is one row; a model row only groups two or more.
              const [only] = members;
              if (members.length === 1 && only) return row(only, undefined);
              const keys = members.map((setting) => setting.key);
              const count = keys.filter((key) => ticked.has(key)).length;
              const id = `${idBase}-group-${group}`;
              return (
                <div key={model}>
                  <label
                    htmlFor={id}
                    className="relative flex cursor-pointer items-center gap-3 px-4 py-2.5 text-sm hover:bg-accent"
                  >
                    <span
                      aria-hidden="true"
                      className="absolute top-[calc(50%+8px)] bottom-0 left-[23px] w-px bg-foreground/20"
                    />
                    <Tick
                      id={id}
                      checked={count === keys.length}
                      mixed={count > 0 && count < keys.length}
                      disabled={disabled}
                      onChange={() => set(keys, count < keys.length)}
                    />
                    <span className="min-w-0 break-words font-medium text-foreground">{model}</span>
                  </label>
                  {members.map((setting, index) =>
                    row(setting, { last: index === members.length - 1 }),
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </fieldset>
    </div>
  );
}
