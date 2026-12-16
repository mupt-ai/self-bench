import { coveredPath, docsPriority, MAX_DOC_FILES } from "../../contracts/docs-checks.js";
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

// Terminal reads can split an arrow across chunks, or batch several keys together.
async function pickerKeys(page: Pick<Page, "keys">) {
  let chunk = (await page.keys()) ?? "";
  // Wait briefly to distinguish a lone Escape from a CSI or SS3 prefix.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control sequences
  const partial = /\x1b(?:[[O][0-?]*[ -/]*)?$/;
  while (partial.test(chunk)) {
    const more = await page.keys(100);
    if (!more) {
      if (chunk.endsWith("\x1b")) throw new Cancelled();
      chunk = chunk.replace(partial, "");
      break;
    }
    chunk += more;
  }
  // Escape immediately preceding another escape sequence is a cancel, not an Alt chord.
  if (chunk.includes("\x03") || chunk.includes("\x1b\x1b")) throw new Cancelled();
  // Consume unsupported escape sequences (including Alt chords) as a unit.
  const tokens =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control sequences
    chunk.match(/\x1b[[O][0-?]*[ -/]*[@-~]|\x1b[\s\S]|[^\x1b\x01\t\r\n]+|[\x01\t\r\n]/g) ?? [];
  return tokens.flatMap((key) => {
    if (!key.startsWith("\x1b")) return [key];
    if (key === "\x1bOA" || key === "\x1b[A") return ["\x1b[A"];
    if (key === "\x1bOB" || key === "\x1b[B") return ["\x1b[B"];
    return [];
  });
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
    // Never submit a stale selection on a queued Enter after a rejected toggle.
    if (status) pending.length = 0;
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
        `  ${selected.size} selected. Folders include all contents.`,
        ...(status ? [status] : []),
        hintLine("↑↓ move", "tab toggle", "ctrl+a matching files", "enter confirm", "esc cancel"),
      ]);
      const tokens = await pickerKeys(page);
      if (!tokens.length) continue;
      pending.push(...tokens.reverse());
    }
    const keys = pending.pop() ?? "";
    status = "";
    if (keys === "\x1b[A") at = Math.max(0, at - 1);
    else if (keys === "\x1b[B") at = Math.max(0, Math.min(rows.length - 1, at + 1));
    else if (keys === "\x01") {
      const files = rows.filter((path) => !path.endsWith("/") && !coveredPath(path, selected));
      if (files.length + selected.size > MAX_DOC_FILES)
        status = "Narrow the search to select up to 4,096 files.";
      else for (const path of files) selected.add(path);
    } else if (keys === "\t") {
      if (!path) {
        status = "No matching path to select.";
        continue;
      }
      if (selected.delete(path)) continue;
      if (
        [...selected].some(
          (item) =>
            (item.endsWith("/") && path.startsWith(item)) ||
            (path.endsWith("/") && item.startsWith(path)),
        )
      )
        status = "Remove the overlapping selection first.";
      else if (selected.size === MAX_DOC_FILES) status = "Select up to 4,096 paths.";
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
