import { coveredPath } from "../../../../src/contracts/docs-checks";

/** A repository path in the docs picker. Folders are keyed without their trailing slash. */
export type DocsNode = {
  id: string;
  name: string;
  folder: boolean;
  /** Offered whole by the server. A folder too large to share whole still lists its files. */
  selectable: boolean;
  children: string[];
  /** Files under a folder, or 1 for a file. */
  files: number;
};

export type CheckState = "checked" | "mixed" | "unchecked";

const ROOT = "";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Build the folder tree from the server's choices (`docs/` for a folder, `docs/a.md` for a file). */
export function buildDocsTree(choices: readonly string[]) {
  const nodes = new Map<string, DocsNode>([
    [ROOT, { id: ROOT, name: "", folder: true, selectable: false, children: [], files: 0 }],
  ]);
  const ensure = (id: string, folder: boolean): DocsNode => {
    const existing = nodes.get(id);
    if (existing) {
      if (folder) existing.folder = true;
      return existing;
    }
    const slash = id.lastIndexOf("/");
    const parent = ensure(slash < 0 ? ROOT : id.slice(0, slash), true);
    const node = {
      id,
      name: id.slice(slash + 1),
      folder,
      selectable: false,
      children: [],
      files: 0,
    };
    nodes.set(id, node);
    parent.children.push(id);
    return node;
  };
  for (const choice of choices) {
    const folder = choice.endsWith("/");
    ensure(folder ? choice.slice(0, -1) : choice, folder).selectable = true;
  }
  const finish = (node: DocsNode): number => {
    node.children.sort((a, b) => {
      const left = nodes.get(a) as DocsNode;
      const right = nodes.get(b) as DocsNode;
      return Number(right.folder) - Number(left.folder) || collator.compare(left.name, right.name);
    });
    node.files = node.folder
      ? node.children.reduce((sum, id) => sum + finish(nodes.get(id) as DocsNode), 0)
      : 1;
    return node.files;
  };
  finish(nodes.get(ROOT) as DocsNode);
  return nodes;
}

const under = (id: string, scope: string) => id === scope || id.startsWith(`${scope}/`);

/**
 * Each path's checkbox state, and the fewest paths that cover every checked file: a folder
 * the server offers whole stands for all of its files.
 */
export function docsSelection(nodes: Map<string, DocsNode>, checked: (id: string) => boolean) {
  const states = new Map<string, CheckState>();
  const paths: string[] = [];
  let files = 0;
  const visit = (node: DocsNode): CheckState => {
    let state: CheckState;
    if (!node.children.length) state = checked(node.id) ? "checked" : "unchecked";
    else {
      const children = node.children.map((id) => visit(nodes.get(id) as DocsNode));
      state = children.every((child) => child === "checked")
        ? "checked"
        : children.some((child) => child !== "unchecked")
          ? "mixed"
          : "unchecked";
    }
    states.set(node.id, state);
    return state;
  };
  const collect = (node: DocsNode) => {
    const state = states.get(node.id);
    if (state === "unchecked") return;
    if (state === "checked" && node.selectable) {
      paths.push(node.id);
      files += node.files;
    } else for (const id of node.children) collect(nodes.get(id) as DocsNode);
  };
  const root = nodes.get(ROOT) as DocsNode;
  visit(root);
  for (const id of root.children) collect(nodes.get(id) as DocsNode);
  return { states, paths, files };
}

/** The selection after checking or unchecking every file under `scopes`. */
export function toggleDocs(
  nodes: Map<string, DocsNode>,
  selected: readonly string[],
  scopes: readonly string[],
  check: boolean,
) {
  const chosen = new Set(selected);
  const missing = selected.filter((path) => !nodes.has(path));
  const inScope = (id: string) => scopes.some((scope) => under(id, scope));
  const { paths } = docsSelection(nodes, (id) =>
    check ? coveredPath(id, chosen) || inScope(id) : coveredPath(id, chosen) && !inScope(id),
  );
  return [...paths, ...missing];
}

/**
 * Paths whose name contains the query (or whose path does, when the query has a slash), with
 * the folders that lead to them opened.
 */
export function searchDocs(nodes: Map<string, DocsNode>, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  const byPath = needle.includes("/");
  const matches = new Set<string>();
  const shown = new Set<string>([ROOT]);
  const expanded = new Set<string>();
  for (const node of nodes.values()) {
    if (node.id === ROOT || !(byPath ? node.id : node.name).toLowerCase().includes(needle))
      continue;
    matches.add(node.id);
    shown.add(node.id);
    for (let i = node.id.lastIndexOf("/"); i > 0; i = node.id.lastIndexOf("/", i - 1)) {
      const parent = node.id.slice(0, i);
      shown.add(parent);
      expanded.add(parent);
    }
  }
  const visible = (id: string) => {
    if (shown.has(id)) return true;
    for (let i = id.lastIndexOf("/"); i > 0; i = id.lastIndexOf("/", i - 1))
      if (matches.has(id.slice(0, i))) return true;
    return false;
  };
  const files = [...matches].filter((id) => !nodes.get(id)?.folder);
  return { matches, files, expanded: [...expanded], visible };
}
