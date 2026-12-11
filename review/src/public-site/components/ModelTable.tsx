import { thinkingLevels } from "../../../../src/contracts/models";
import { knownCostLabel } from "../../../../src/evaluation/cost/total";
import {
  cohortBreakdown,
  rankSettings,
  SETTINGS_TABLE_COLUMNS,
  type SettingsTableColumnId,
} from "../../../../src/public/setting-table";
import { type SortDirection, sortRows, useTableSort } from "../../lib/table-sort";
import { minutesTick } from "../chart-views";
import type { PublicSetting } from "../contract";
import {
  dollars,
  harnessLabel,
  percent,
  reasoningLabel,
  settingLabel,
  vendorColor,
} from "../format";
import { AdaptiveTable, type Column } from "../mobile/AdaptiveTable";

type SortKey = "reasoning" | "accuracy" | "cost" | "time";

/** What each sortable column sorts by, and the way it sorts first. */
const SORTS: Record<SortKey, { value: (row: PublicSetting) => number; first: SortDirection }> = {
  // Reasoning levels in the catalog's order, from default and off up to max.
  reasoning: { value: (row) => thinkingLevels.indexOf(row.reasoningLevel), first: "desc" },
  accuracy: { value: (row) => row.accuracy, first: "desc" },
  cost: { value: (row) => row.costPerTaskUsd, first: "asc" },
  // An untimed setting sorts as the slowest.
  time: { value: (row) => row.minutesPerTask ?? Number.POSITIVE_INFINITY, first: "asc" },
};
const FIRST = Object.fromEntries(
  Object.entries(SORTS).map(([key, sort]) => [key, sort.first]),
) as Record<SortKey, SortDirection>;

/**
 * Every setting, most accurate first, with bars so the table reads as a chart too. Reasoning,
 * accuracy, cost and time sort from their headers. `activeId` and `highlighted` come from the chart:
 * the setting its pointer is on, and the settings of the vendor chip it highlights. A row the
 * pointer is on goes the other way, through `onRowHover`, to light up its point.
 */
export function ModelTable({
  settings,
  activeId = null,
  highlighted = null,
  onRowHover,
}: {
  settings: PublicSetting[];
  activeId?: string | null;
  highlighted?: ReadonlySet<string> | null;
  onRowHover?: (id: string | null) => void;
}) {
  const { sort, toggle } = useTableSort<SortKey>({ key: "accuracy", direction: "desc" }, FIRST);
  // Most accurate, then cheapest: the order settings that tie keep under any sort.
  const ranked = rankSettings(settings);
  const rows = sortRows(ranked, SORTS[sort.key].value, sort.direction);
  const maxCost = Math.max(...rows.map((row) => row.costPerTaskUsd), 0.01);
  const maxMinutes = Math.max(...rows.map((row) => row.minutesPerTask ?? 0), 1);
  const columnSpec: Record<
    SettingsTableColumnId,
    Omit<Column<PublicSetting, SortKey>, "header">
  > = {
    model: {
      role: "title",
      cell: (row) => (
        // Baselines line up, so the frontier tag sits on the name's line, not its middle.
        <span className="flex items-baseline gap-2 font-medium">
          <span className="size-2 shrink-0 self-center" style={{ background: vendorColor(row) }} />
          {settingLabel(row, settings)}
          {row.onFrontier && (
            <span
              className="font-mono text-[10px] text-muted-foreground compact:text-[11px]"
              title="On the Pareto frontier"
            >
              frontier
            </span>
          )}
        </span>
      ),
    },
    harness: { role: "detail", cell: harnessLabel },
    reasoning: {
      role: "detail",
      cell: reasoningLabel,
      sort: { key: "reasoning", first: SORTS.reasoning.first },
    },
    accuracy: {
      role: "metric",
      className: "w-48",
      cell: (row) => {
        const breakdown = cohortBreakdown(row);
        return (
          <span className="flex flex-col gap-0.5">
            <Bar
              value={row.accuracy / 100}
              label={percent(row.accuracy)}
              color="var(--foreground)"
            />
            {breakdown && (
              <span className="text-right font-mono text-[10px] text-muted-foreground compact:text-[11px]">
                {breakdown}
              </span>
            )}
          </span>
        );
      },
      sort: { key: "accuracy", first: SORTS.accuracy.first },
    },
    cost: {
      role: "metric",
      className: "w-48",
      cell: (row) => (
        <Bar
          value={row.costPerTaskUsd / maxCost}
          label={knownCostLabel(row.costPerTaskUsd, dollars, row.costedTasks)}
          color="var(--muted-fg)"
        />
      ),
      sort: { key: "cost", first: SORTS.cost.first },
    },
    time: {
      role: "metric",
      className: "w-48",
      cell: (row) =>
        row.minutesPerTask === undefined ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <Bar
            value={row.minutesPerTask / maxMinutes}
            label={minutesTick(row.minutesPerTask)}
            color="var(--muted-fg)"
          />
        ),
      sort: { key: "time", first: SORTS.time.first },
    },
  };
  // Column order and headers come straight from `SETTINGS_TABLE_COLUMNS` so SSR and UI match.
  const columns: Column<PublicSetting, SortKey>[] = SETTINGS_TABLE_COLUMNS.map((column) => ({
    header: column.header,
    ...columnSpec[column.id],
  }));
  return (
    <AdaptiveTable
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      sort={sort}
      onSort={toggle}
      onRowHover={onRowHover && ((row) => onRowHover(row?.id ?? null))}
      rowClassName={(row) =>
        row.id === activeId
          ? "bg-(--row-mark)"
          : highlighted === null
            ? ""
            : highlighted.has(row.id)
              ? "bg-muted/50"
              : "opacity-45"
      }
    />
  );
}

function Bar({ value, label, color }: { value: number; label: string; color: string }) {
  return (
    <span className="flex items-center gap-2">
      {/* A see-through track, so a marked row's colour shows through it. */}
      <span className="h-1.5 flex-1 bg-foreground/5">
        <span
          className="block h-full"
          style={{ width: `${Math.max(2, value * 100)}%`, background: color, opacity: 0.7 }}
        />
      </span>
      <span className="w-14 text-right font-mono tabular-nums">{label}</span>
    </span>
  );
}
