import { useState } from "react";
import { REPO_HEADINGS } from "../../../src/public/seo";
import { NO_COMPLETE_SETTINGS } from "../../../src/public/visible-results";
import { ChartViewChips } from "../../shared/components/ChartViewChips";
import type { ChartView } from "../../shared/lib/chart-views";
import type { PublicSetting } from "../../shared/lib/results-contract";
import { pageBody, revealGroup } from "../effects/marks";
import { PANEL } from "../frame";
import { ChartFilters, useSettingFilters } from "./ChartFilters";
import { ModelTable } from "./ModelTable";
import { ResultsChart } from "./ResultsChart";

/** Which settings the chart and the table mark, as they mark them for each other. */
export interface SettingMarks {
  /** The setting the chart's pointer is on. */
  activeId: string | null;
  /** The table row under the pointer, which lights up its point. */
  rowId: string | null;
  /** The settings of the vendor chip the chart highlights. */
  highlighted: ReadonlySet<string> | null;
  onActiveChange: (id: string | null) => void;
  onHighlightChange: (ids: ReadonlySet<string> | null) => void;
  onRowHover: (id: string | null) => void;
}

/**
 * Marks that start clear, for a page showing one set of settings. A page that is reused for
 * other settings passes `releaseId`, and nothing stays marked from the last one.
 */
export function useSettingMarks(releaseId?: string): SettingMarks {
  const [activeId, onActiveChange] = useState<string | null>(null);
  const [highlighted, onHighlightChange] = useState<ReadonlySet<string> | null>(null);
  const [rowId, onRowHover] = useState<string | null>(null);
  const [markedRelease, setMarkedRelease] = useState(releaseId);
  if (markedRelease !== releaseId) {
    setMarkedRelease(releaseId);
    onActiveChange(null);
    onHighlightChange(null);
    onRowHover(null);
  }
  return {
    activeId,
    rowId,
    highlighted,
    onActiveChange,
    onHighlightChange,
    onRowHover,
  };
}

/**
 * The results of a set of settings: the accuracy-against-cost chart and every setting's row, each
 * marking what the other points at. A repository page and a group page show them alike.
 */
export function SettingsPanels({
  settings,
  chartKey,
  side = false,
  note,
  ...marks
}: SettingMarks & {
  settings: PublicSetting[];
  /** Starts the chart afresh when it changes: another release's settings. */
  chartKey: string;
  /** The chart beside the table, on a wide window, rather than above it. */
  side?: boolean;
  /** A line under the table's heading. */
  note?: string;
}) {
  const filters = useSettingFilters(settings, chartKey);
  const shown = settings.filter(filters.shows);
  const [view, setView] = useState<ChartView>("accuracy-cost");
  if (settings.length === 0)
    return (
      <p className="text-muted-foreground" {...pageBody}>
        {NO_COMPLETE_SETTINGS}
      </p>
    );
  return (
    // Side by side, the chart stays in view while the table scrolls past it.
    <div
      {...pageBody}
      className={`flex flex-col gap-8 ${
        side
          ? "min-[90rem]:grid min-[90rem]:grid-cols-[minmax(420px,2fr)_minmax(720px,3fr)] min-[90rem]:items-start min-[90rem]:gap-6"
          : ""
      }`}
    >
      <section
        {...revealGroup}
        data-morph="chart"
        // min-w-0: side by side, each column keeps to its grid track, whatever its content.
        className={`flex min-w-0 flex-col gap-3 ${side ? "min-[90rem]:sticky min-[90rem]:top-[calc(var(--bar-top)_+_1rem)]" : ""}`}
      >
        <h2 className="text-base font-medium">Model Tradeoffs</h2>
        <div className={`relative p-2 ${PANEL}`}>
          <ChartFilters
            groups={filters.groups}
            hiddenOf={filters.hiddenOf}
            toggle={filters.toggle}
          />
          {shown.length === 0 ? (
            <p className="p-2 text-sm text-muted-foreground">No settings match these filters.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {/* Clear of the filters button in the chart's corner. */}
              <div className="pr-9">
                <ChartViewChips view={view} onChange={setView} />
              </div>
              <ResultsChart
                key={`${chartKey}:${filters.filterKey}`}
                view={view}
                settings={shown}
                onActiveChange={marks.onActiveChange}
                onHighlightChange={marks.onHighlightChange}
                selectedId={marks.rowId}
              />
            </div>
          )}
        </div>
      </section>

      <section className="flex min-w-0 flex-col gap-3" data-morph="table" {...revealGroup}>
        <h2 className="text-sm font-medium">{REPO_HEADINGS.settings}</h2>
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
        {shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">No settings match these filters.</p>
        ) : (
          <ModelTable
            settings={shown}
            activeId={marks.activeId ?? marks.rowId}
            highlighted={marks.highlighted}
            onRowHover={marks.onRowHover}
          />
        )}
      </section>
    </div>
  );
}
