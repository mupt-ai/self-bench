import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";

export const ansi = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  coral: "\x1b[38;5;209m",
  cyan: "\x1b[38;5;117m",
  green: "\x1b[38;5;114m",
  gray: "\x1b[38;5;245m",
  red: "\x1b[38;5;203m",
  yellow: "\x1b[38;5;221m",
};
const { reset, gray, coral, bold, yellow, green } = ansi;
export const SPINNER = ["◒", "◐", "◓", "◑"];
const edge = `${gray}│${reset}`;
export const grayLine = (text: string) => `${gray}${text}${reset}`;
export const promptLine = (text: string) => `${bold}${text}${reset}`;
const safe = (text: string) => text.replace(/\p{Cc}/gu, " ");

// Wrap plain text before adding styles. Reserve a gutter and the terminal's last cell.
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of safe(text).split(" ")) {
    if (line && stringWidth(`${line} ${word}`) > width) {
      lines.push(line);
      line = "";
    }
    if (line) line += " ";
    if (stringWidth(word) <= width) line += word;
    else
      for (const char of word) {
        if (stringWidth(line + char) > width) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
  }
  return [...lines, line];
}

export function hints(width: number, ...items: string[]) {
  const lines: string[] = [];
  let row = "";
  for (const item of items) {
    const [key, ...words] = item.split(" ");
    if (row && stringWidth(row) + 3 + item.length > width) {
      lines.push(row);
      row = "";
    }
    if (row) row += grayLine(" • ");
    row += key + grayLine(` ${words.join(" ")}`);
  }
  return [...lines, row];
}

export function option(label: string, active: boolean, checked?: boolean) {
  const mark = checked === undefined ? (active ? "●" : "○") : checked ? "◼" : "◻";
  return `${active || checked ? coral : gray}${mark}${reset} ${active ? promptLine(label) : grayLine(label)}`;
}

export interface Layout {
  focus?: number;
  pinned?: number;
  footer?: string[];
  problem?: string;
  mark?: string;
}

/** Keep the current choice and controls visible, even when descriptions fill the screen. */
export function frame(lines: string[], layout: Layout, width: number, rows: number) {
  const { focus = 0, pinned = 1, footer = [], problem, mark } = layout;
  const tint = problem ? yellow : coral;
  const rail = `${tint}│${reset}  `;
  const head = lines.slice(0, pinned);
  const tail = [
    ...(problem ? wrap(problem, width).map((l) => `${yellow}${l}${reset}`) : []),
    ...footer,
  ];
  const room = Math.max(1, rows - 4 - head.length - tail.length);
  const start = Math.max(
    0,
    Math.min(lines.length - pinned - room, focus - pinned - Math.floor(room / 2)),
  );
  const body = lines.slice(pinned + start, pinned + start + room);
  const result = [
    edge,
    `${tint}${mark ?? (problem ? "▲" : "◆")}${reset}  ${head.shift()}`,
    ...[...head, ...body, ...tail].map((l) => rail + l),
    `${tint}└${reset}`,
  ];
  // Never let a tiny window or a long external label push the cursor into scrollback.
  return result.slice(0, Math.max(1, rows - 1)).map((line) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 8 hyperlink targets take no cells
    const plain = stripVTControlCharacters(line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, ""));
    if (stringWidth(plain) <= width + 3) return line;
    return `${wrap(plain, width + 2)[0]}…`;
  });
}

export class Flow {
  private opened = false;
  constructor(private readonly subtitle: string) {}
  open() {
    if (this.opened) return;
    this.opened = true;
    console.error(
      `\n${gray}┌${reset}  ${promptLine("SelfBench")}\n${edge}  ${grayLine(this.subtitle)}`,
    );
  }
  answer(question: string, answer: string) {
    this.open();
    const detail = wrap(answer, Math.max(1, (process.stderr.columns || 80) - 4)).map(
      (line) => `${edge}  ${grayLine(line)}`,
    );
    console.error([edge, `${green}◇${reset}  ${question}`, ...detail].join("\n"));
  }
  close() {
    if (this.opened) console.error(grayLine("└"));
    this.opened = false;
  }
}
