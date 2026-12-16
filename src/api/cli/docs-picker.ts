import { docsPriority } from "../../contracts/docs-checks.js";
import {
  Cancelled,
  cursor,
  hintLine,
  inputDisplay,
  onPage,
  type Page,
  promptLine,
  TextInput,
} from "./tui.js";

export async function pickDocs(choices: string[]) {
  if (!choices.length) throw new Error("No supported files found in this repository.");
  return onPage("Docs Checks", (page) => selectDocs(page, choices));
}

export async function selectDocs(page: Pick<Page, "render" | "keys" | "width">, choices: string[]) {
  const input = new TextInput();
  const selected = new Set<string>();
  const ranked = choices.sort((a, b) => docsPriority(a) - docsPriority(b));
  // Page.keys coalesces keystrokes. Keep arrow sequences and text runs intact,
  // but apply every move, toggle and confirmation in order before redrawing.
  const pending: string[] = [];
  let at = 0;
  let status = "";
  for (;;) {
    const query = input.value.toLowerCase();
    const rows = ranked.filter((path) => path.toLowerCase().includes(query));
    const size = Math.max(1, (process.stderr.rows || 24) - 15);
    const start = Math.max(0, at - size + 1);
    const path = rows[at];
    if (!pending.length) {
      page.render([
        promptLine("Choose Documentation"),
        `  ${inputDisplay(input.value, page.width, "Search files and folders…")}`,
        ...rows
          .slice(start, start + size)
          .map(
            (value, i) =>
              `${cursor(i + start === at)}[${selected.has(value) ? "x" : " "}] ${value}`,
          ),
        ...(!path ? ["  No matches"] : []),
        `  ${selected.size}/20 selected. Folders include all contents.`,
        ...(status ? [status] : []),
        hintLine("↑↓ move", "tab toggle", "enter confirm", "esc cancel"),
      ]);
      const chunk = (await page.keys()) ?? "";
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control sequences
      const tokens = chunk.match(/\x1b\[[0-9;?]*[A-Za-z~]|[^\x1b\t\r\n\x03]+|[\s\S]/g);
      if (!tokens) continue;
      pending.push(...tokens.reverse());
    }
    const keys = pending.pop() ?? "";
    status = "";
    if (keys === "\x1b[A") at = Math.max(0, at - 1);
    else if (keys === "\x1b[B") at = Math.max(0, Math.min(rows.length - 1, at + 1));
    else if (keys === "\t") {
      if (!path || selected.delete(path)) continue;
      if (
        [...selected].some(
          (item) =>
            (item.endsWith("/") && path.startsWith(item)) ||
            (path.endsWith("/") && item.startsWith(path)),
        )
      )
        status = "Remove the overlapping selection first.";
      else if (selected.size === 20) status = "Select up to 20 paths.";
      else selected.add(path);
    } else {
      const action = input.feed(keys);
      if (action === "cancel" || action === "back") throw new Cancelled();
      if (action === "submit") {
        if (selected.size) return [...selected].join(",");
        status = "Press Tab to select a file or folder.";
      }
      at = 0;
    }
  }
}
