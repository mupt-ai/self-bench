import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../primitives/dropdown-menu";
import {
  type ConfigurationColumn,
  type Facet,
  facets,
  facetValues,
  matchingFacets,
} from "./configuration-facets";
import { RunStateFilter } from "./ResultsFilters";
import { type RunState, SortIcon } from "./ResultsMarks";
import type { Configuration } from "./results-model";
import { configurationColor } from "./results-presentation";
import type { Order } from "./results-view";

/**
 * A facet's filter: a button reading "All Vendors" until values are chosen, then the facet and
 * the first of them, with how many more. It opens to a checklist of every value, each with how
 * many configurations have it given the other facets' choices, and stays open while values are
 * checked. Any of a facet's values may match; every facet must. A vendor carries its color.
 */
function FacetMenu({
  facet,
  configurations,
  chosen,
  onToggle,
  onClear,
}: {
  facet: Facet;
  configurations: readonly Configuration[];
  chosen: Readonly<Record<string, readonly string[]>>;
  onToggle(facet: string, value: string): void;
  onClear(facet: string): void;
}) {
  const picked = chosen[facet.key] ?? [];
  const { [facet.key]: _, ...others } = chosen;
  const candidates = matchingFacets(configurations, others);
  const values = [...new Set([...facetValues(facet, configurations), ...picked])];
  const count = (entry: string) =>
    candidates.filter((configuration) => facet.values(configuration).includes(entry)).length;
  const color = (entry: string) => {
    const configuration = configurations.find((item) => facet.values(item).includes(entry));
    return facet.key === "vendor" && configuration ? configurationColor(configuration) : undefined;
  };
  const [first] = picked;
  // Choosing keeps the menu open, so several values can be checked in one go.
  const stayOpen = (event: Event) => event.preventDefault();
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={picked.length ? `${facet.label}: ${picked.join(", ")}` : facet.all}
          className={cn(
            "group flex h-8 items-center gap-2 rounded-md border bg-transparent px-3 text-xs font-medium whitespace-nowrap transition-colors hover:border-foreground/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            first
              ? "border-foreground/40 bg-foreground/5 text-foreground"
              : "border-input text-muted-foreground",
          )}
        >
          {first ? (
            <>
              <span className="font-medium text-muted-foreground">{facet.label}</span>
              {color(first) && (
                <span
                  className="size-2 rounded-full"
                  style={{ background: color(first) }}
                  aria-hidden="true"
                />
              )}
              {first}
              {picked.length > 1 && (
                <span className="font-medium tabular-nums text-muted-foreground">
                  +{picked.length - 1}
                </span>
              )}
            </>
          ) : (
            facet.all
          )}
          <ChevronDown
            className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52 p-1.5" aria-label={facet.label}>
        <DropdownMenuCheckboxItem
          checked={!picked.length}
          onSelect={stayOpen}
          onCheckedChange={() => onClear(facet.key)}
          className="gap-2.5 text-xs data-[state=checked]:bg-foreground/[0.04]"
        >
          <span className="size-2 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-medium">{facet.all}</span>
          <span className="text-muted-foreground tabular-nums">{candidates.length}</span>
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {values.map((entry) => (
          <DropdownMenuCheckboxItem
            key={entry}
            checked={picked.includes(entry)}
            onSelect={stayOpen}
            onCheckedChange={() => onToggle(facet.key, entry)}
            className={cn(
              "gap-2.5 text-xs data-[state=checked]:bg-foreground/[0.04]",
              // Nothing to show with the other choices: still choosable, but quiet.
              !count(entry) && "text-muted-foreground",
            )}
          >
            <span
              className="size-2 shrink-0"
              style={{ background: color(entry) }}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate font-medium">{entry}</span>
            <span className="text-muted-foreground tabular-nums">{count(entry)}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Above the table: a filter per facet (vendor, provider, reasoning, harness), then toggles for
 * each configuration state. `end` sits at the right of the filters.
 */
export function ConfigurationToolbar({
  end,
  configurations,
  states,
  chosenStates,
  chosen,
  onToggleState,
  onToggleFacet,
  onClearFacet,
}: {
  end?: ReactNode;
  configurations: readonly Configuration[];
  /** The state of each configuration the facets leave, for the toggles' counts. */
  states: readonly RunState[];
  chosenStates: ReadonlySet<RunState>;
  chosen: Readonly<Record<string, readonly string[]>>;
  onToggleState(state: RunState): void;
  onToggleFacet(facet: string, value: string): void;
  onClearFacet(facet: string): void;
}) {
  const any = Object.values(chosen).some((values) => values.length > 0);
  return (
    <div className="mb-3 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {facets.map((facet) => (
          <FacetMenu
            key={facet.key}
            facet={facet}
            configurations={configurations}
            chosen={chosen}
            onToggle={onToggleFacet}
            onClear={onClearFacet}
          />
        ))}
        {any && (
          <button
            type="button"
            className="h-8 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => {
              for (const facet of facets) onClearFacet(facet.key);
            }}
          >
            Clear Filters
          </button>
        )}
        {end && <div className="ml-auto">{end}</div>}
      </div>
      <RunStateFilter states={states} selected={chosenStates} onToggle={onToggleState} />
    </div>
  );
}

/** Picks how the configurations show: the table of their runs, or the grid of their tasks. */
export function LayoutToggle({
  layout,
  onChange,
}: {
  layout: "table" | "grid";
  onChange(layout: "table" | "grid"): void;
}) {
  return (
    <fieldset className="flex h-8 border border-border bg-card text-xs font-medium [&>button+button]:border-l [&>button+button]:border-border">
      <legend className="sr-only">Layout</legend>
      {(["table", "grid"] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={layout === option}
          className={cn(
            "px-3 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            layout === option && "bg-foreground/[0.06] text-foreground",
          )}
          onClick={() => onChange(option)}
        >
          {option === "table" ? "Table" : "Grid"}
        </button>
      ))}
    </fieldset>
  );
}

/** A table heading that sorts by its column: ascending, then descending, then off. */
export function ColumnHeading({
  label,
  column,
  order,
  className,
  onSort,
}: {
  label: string;
  column: ConfigurationColumn;
  order: Order<ConfigurationColumn> | undefined;
  className?: string;
  onSort(column: ConfigurationColumn): void;
}) {
  const active = order?.by === column ? (order.descending ? "descending" : "ascending") : undefined;
  return (
    <th className={cn("text-right", className)} aria-sort={active ?? "none"}>
      <button
        type="button"
        className={cn(
          "inline-flex items-center gap-1 font-medium hover:text-foreground",
          active && "text-foreground",
        )}
        onClick={() => onSort(column)}
      >
        {label}
        <SortIcon order={active} />
      </button>
    </th>
  );
}
