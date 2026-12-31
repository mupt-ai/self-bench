import { hotkeysCoreFeature, syncDataLoaderFeature } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { useMemo, useRef, useState } from "react";
import { coveredPath, MAX_DOC_FILES } from "../../../src/contracts/docs-checks";
import { Button, SearchInput } from "../../shared/ui/ui";
import { ROW, TreeRow } from "./DocsTreeRow";
import { buildDocsTree, type DocsNode, docsSelection, searchDocs, toggleDocs } from "./docs-tree";

const ROWS_SHOWN = 12;
const OVERSCAN = 8;

/** The folders that lead to each selected path, so a returning selection shows where it is. */
function openedFor(selected: readonly string[]) {
  const opened = new Set<string>();
  for (const path of selected)
    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1))
      opened.add(path.slice(0, i));
  return [...opened];
}

/** The repository's files as a tree with checkboxes, virtualized for large repositories. */
export function DocsTree({
  choices,
  selected,
  setSelection,
  available,
  disabled,
}: {
  choices: string[];
  selected: string[];
  setSelection(paths: string[]): void;
  /** Selectable paths without a trailing slash, to flag a selection the repository no longer has. */
  available: ReadonlyMap<string, string>;
  disabled: boolean;
}) {
  const nodes = useMemo(() => buildDocsTree(choices), [choices]);
  const [query, setQuery] = useState("");
  const search = useMemo(() => searchDocs(nodes, query), [nodes, query]);
  const [browse, setBrowse] = useState(() => ({ nodes, opened: openedFor(selected) }));
  if (browse.nodes !== nodes) setBrowse({ nodes, opened: openedFor(selected) });
  // Folders opened or closed during a search stay that way until the query changes.
  const [searching, setSearching] = useState<{ search: typeof search; opened: string[] }>();
  const expandedItems = search
    ? searching?.search === search
      ? searching.opened
      : search.expanded
    : browse.opened;
  const [notice, setNotice] = useState("");

  const chosen = useMemo(() => new Set(selected), [selected]);
  const selection = useMemo(
    () => docsSelection(nodes, (id) => coveredPath(id, chosen)),
    [nodes, chosen],
  );
  const missing = selected.filter((path) => !available.has(path));

  const commit = (next: string[]) => {
    if (next.length > MAX_DOC_FILES) {
      setNotice("Select up to 4,096 paths. Choose whole folders instead of their files.");
      return;
    }
    setNotice("");
    setSelection(next);
  };
  const apply = (scopes: string[], check: boolean) => {
    if (!disabled && scopes.length) commit(toggleDocs(nodes, selected, scopes, check));
  };
  const toggle = (id: string) => apply([id], selection.states.get(id) !== "checked");

  const dataLoader = useMemo(
    () => ({
      getItem: (id: string) => nodes.get(id) as DocsNode,
      getChildren: (id: string) => {
        const children = nodes.get(id)?.children ?? [];
        return search ? children.filter(search.visible) : children;
      },
    }),
    [nodes, search],
  );

  const scroller = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const tree = useTree<DocsNode>({
    rootItemId: "",
    dataLoader,
    state: { expandedItems },
    setExpandedItems: (update) => {
      const opened = typeof update === "function" ? update(expandedItems) : update;
      if (search) setSearching({ search, opened });
      else setBrowse({ nodes, opened });
    },
    getItemName: (item) => item.getItemData().name,
    isItemFolder: (item) => item.getItemData().folder,
    onPrimaryAction: (item) => {
      if (!item.isFolder()) toggle(item.getId());
    },
    scrollToItem: (item) => {
      const element = scroller.current;
      if (!element) return;
      const top = item.getItemMeta().index * ROW;
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + ROW > element.scrollTop + element.clientHeight)
        element.scrollTop = top + ROW - element.clientHeight;
    },
    hotkeys: {
      customToggleChecked: {
        hotkey: "Space",
        preventDefault: true,
        handler: (_event, tree) => toggle(tree.getFocusedItem().getId()),
      },
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature],
  });

  const items = tree.getItems();
  const height = Math.min(items.length, ROWS_SHOWN) * ROW;
  const first = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN);
  const last = Math.min(items.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN);
  const rows = items.slice(first, last);
  // Keep the focused row mounted when it scrolls out of view, so focus and its keys stay in the
  // tree. Rows stay in index order, so React never moves the focused node, which would blur it.
  const focused = items.findIndex((item) => item.isFocused());
  if (focused >= 0 && focused < first) rows.unshift(items[focused]);
  if (focused >= last) rows.push(items[focused]);
  const container = tree.getContainerProps("Repository Files");
  const needle = query.trim().toLowerCase();

  return (
    <div className="grid min-w-0 gap-2 font-normal">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SearchInput
          className="min-w-48 flex-1"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setScrollTop(0);
            if (scroller.current) scroller.current.scrollTop = 0;
          }}
          onKeyDown={(event) => {
            // In a form, Enter would submit it: a search must not start a batch.
            if (event.key === "Enter") event.preventDefault();
            if (event.key !== "ArrowDown" || !items.length) return;
            event.preventDefault();
            items[0].setFocused();
            tree.updateDomFocus();
          }}
          aria-label="Search Files and Folders"
          placeholder="Search Files and Folders…"
        />
        {search && search.matches.size > 1 && (
          <Button onClick={() => apply([...search.matches], true)}>Select All Matches</Button>
        )}
      </div>
      <div className="min-w-0 overflow-hidden rounded-md border border-input bg-background">
        {items.length ? (
          <div
            {...container}
            ref={(element: HTMLDivElement | null) => {
              scroller.current = element;
              container.ref(element);
            }}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            style={{ height: height + 8 }}
            className="overflow-y-auto overscroll-contain py-1 outline-none"
          >
            <div className="relative" style={{ height: items.length * ROW }}>
              {rows.map((item) => (
                <TreeRow
                  key={item.getId()}
                  item={item}
                  state={selection.states.get(item.getId()) ?? "unchecked"}
                  match={search?.matches.has(item.getId()) ? needle : undefined}
                  disabled={disabled}
                  onCheck={() => toggle(item.getId())}
                />
              ))}
            </div>
          </div>
        ) : (
          <p role="status" className="px-3 py-2.5 text-sm text-muted-foreground">
            No matching files or folders.
          </p>
        )}
      </div>
      <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
        <span role="status" className="text-muted-foreground tabular-nums">
          {selection.files
            ? `${selection.files.toLocaleString()} ${selection.files === 1 ? "file" : "files"} selected`
            : "No files selected."}
        </span>
        {selected.length > 0 && (
          <Button
            variant="ghost"
            size="small"
            onClick={() => {
              setNotice("");
              setSelection([]);
            }}
          >
            Clear Selection
          </Button>
        )}
      </div>
      {notice && (
        <span role="alert" className="text-sm text-destructive">
          {notice}
        </span>
      )}
      {missing.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <span role="alert" className="text-destructive wrap-anywhere">
            Not in this version of the repository: {missing.join(", ")}.
          </span>
          <Button
            size="small"
            // Keep the files a selection still covers, as when a folder is no longer offered whole.
            onClick={() => commit(selection.paths)}
          >
            Remove Unavailable
          </Button>
        </div>
      )}
    </div>
  );
}
