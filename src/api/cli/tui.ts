import {
  ansi,
  Flow,
  frame,
  grayLine,
  hints,
  type Layout,
  option,
  promptLine,
  wrap,
} from "./inline.js";

export { ansi, grayLine, promptLine, SPINNER } from "./inline.js";

/** Whether prompts can draw: both the keyboard and the screen are a terminal. */
export const interactive = () => process.stdin.isTTY === true && process.stderr.isTTY === true;

/** A finished step, kept on the normal screen. */
export function step(text: string): void {
  console.error(interactive() ? `${ansi.green}✓${ansi.reset} ${text}` : text);
}

/** A URL wrapped inside the page's indent; every piece links to the whole URL. */
export function urlLines(url: string, width: number): string[] {
  const per = Math.max(width, 1);
  const pieces: string[] = [];
  for (let rest = url; rest; ) {
    if (rest.length <= per) {
      pieces.push(rest);
      break;
    }
    let cut = rest.slice(0, per + 1).lastIndexOf("&");
    if (cut <= 0) cut = per;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return pieces.map(
    (piece) => `\x1b]8;;${url}\x1b\\${ansi.cyan}${piece}${ansi.reset}\x1b]8;;\x1b\\`,
  );
}

export function inputDisplay(value: string, width: number, placeholder: string): string {
  const room = Math.max(width - 1, 1);
  const shown = value.length > room ? `…${value.slice(value.length - room + 1)}` : value;
  if (!value && placeholder)
    return `\x1b[7m${placeholder[0]}${ansi.reset}${grayLine(placeholder.slice(1, width))}`;
  return `${shown}\x1b[7m ${ansi.reset}`;
}

/** Typed text, with backspace; reports enter, ctrl+c, and a lone esc. */
export class TextInput {
  value = "";
  feed(chunk: string): "submit" | "cancel" | "back" | undefined {
    if (chunk === "\x1b") return "back";
    // biome-ignore lint/suspicious/noControlCharactersInRegex: drops arrow keys and other sequences
    for (const char of chunk.replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "")) {
      if (char === "\r" || char === "\n") return "submit";
      if (char === "\x03") return "cancel";
      if (char === "\x7f" || char === "\b") this.value = this.value.slice(0, -1);
      else if (char >= " " && char <= "~") this.value += char;
    }
    return undefined;
  }
}

export class Cancelled extends Error {
  constructor(what = "canceled") {
    super(what);
  }
}

/** One inline question, in raw mode, until `close`. */
export class Page {
  get width() {
    return Math.max(1, (process.stderr.columns || 80) - 4);
  }
  private live = 0;
  private rewind() {
    return `${this.live > 1 ? `\x1b[${this.live - 1}A` : ""}\r`;
  }
  private readonly resize = () => {
    // The terminal may have reflowed or scrolled the old rows. Neither the next
    // render nor close can safely move up from here. Start a fresh block once.
    if (this.live) {
      this.live = 0;
      process.stderr.write("\r\n");
    }
    this.waiting?.();
  };
  private readonly chunks: string[] = [];
  private waiting: (() => void) | undefined;
  private readonly onData = (data: Buffer) => {
    this.chunks.push(data.toString("utf8"));
    this.waiting?.();
  };

  constructor(flow: Flow) {
    flow.open();
    process.stderr.on("resize", this.resize);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", this.onData);
    process.stderr.write("\x1b[?25l");
  }

  render(lines: string[], layout: Layout = {}) {
    const rows = frame(lines, layout, this.width, process.stderr.rows || 24);
    const content = rows.map((row) => `${row}${ansi.reset}\x1b[K`).join("\r\n");
    process.stderr.write(`${this.rewind()}${content}\x1b[J`);
    this.live = rows.length;
  }

  /** The next keys typed, or undefined after `ms` without any. */
  async keys(ms?: number): Promise<string | undefined> {
    if (!this.chunks.length)
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
        if (ms !== undefined) setTimeout(resolve, ms);
      });
    this.waiting = undefined;
    return this.chunks.length ? this.chunks.splice(0).join("") : undefined;
  }

  close(): void {
    process.stdin.off("data", this.onData);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stderr.off("resize", this.resize);
    process.stderr.write(`${this.rewind()}\x1b[J\x1b[?25h`);
  }
}

/** Runs `body` on a page, always restoring the terminal. */
export async function onPage<T>(
  subtitle: string | Flow,
  body: (page: Page) => Promise<T>,
): Promise<T> {
  const flow = typeof subtitle === "string" ? new Flow(subtitle) : subtitle;
  const page = new Page(flow);
  let completed = false;
  try {
    const result = await body(page);
    completed = true;
    return result;
  } finally {
    page.close();
    if (!completed || typeof subtitle === "string") flow.close();
  }
}

export interface Choice {
  label: string;
  note?: string;
  description?: string;
}

/** One question: arrows or j/k move, enter or a number picks, esc or q cancels. */
export async function choose(
  subtitle: string | Flow,
  prompt: string,
  choices: Choice[],
  details: string[] = [],
) {
  const index = await onPage(subtitle, async (page) => {
    let at = 0;
    for (;;) {
      const lines = [promptLine(prompt), ...details];
      let focus = 0;
      choices.forEach((choice, index) => {
        if (index === at) focus = lines.length;
        const [first, ...rest] = wrap(`${index + 1}. ${choice.label}`, page.width - 2);
        lines.push(option(first ?? "", index === at), ...rest.map((l) => `  ${l}`));
        const note = [choice.note, choice.description].filter(Boolean).join(" ");
        if (note) lines.push(...wrap(note, page.width - 2).map((l) => `  ${grayLine(l)}`));
      });
      page.render(lines, {
        focus,
        footer: hints(page.width, "↑↓ move", "enter confirm", "esc cancel"),
      });
      const keys = (await page.keys()) ?? "";
      if (keys === "\x1b[A" || keys === "k") at = (at - 1 + choices.length) % choices.length;
      else if (keys === "\x1b[B" || keys === "j") at = (at + 1) % choices.length;
      else if (keys === "\r" || keys === "\n") return at;
      else if (keys === "\x1b" || keys === "q" || keys === "\x03") throw new Cancelled();
      else if (/^[1-9]$/.test(keys) && Number(keys) <= choices.length) return Number(keys) - 1;
    }
  });
  if (subtitle instanceof Flow) subtitle.answer(prompt, choices[index]?.label ?? "");
  return index;
}

/**
 * Reads text (or a secret, masked) on a page. `submit` may refuse it with an error, shown for
 * another try. Esc returns undefined.
 */
export async function ask(
  subtitle: string | Flow,
  prompt: string,
  options: {
    details?: string[];
    secret?: boolean;
    placeholder?: string;
    /** What an empty enter means; without it, a value is required. */
    fallback?: string;
    submit?: (value: string) => Promise<void>;
  },
): Promise<string | undefined> {
  return await onPage(subtitle, async (page) => {
    const input = new TextInput();
    let status = "";
    for (;;) {
      const field = options.secret
        ? inputDisplay("•".repeat(input.value.length), page.width, "Paste the secret")
        : inputDisplay(input.value, page.width, options.placeholder ?? "");
      const lines = [
        promptLine(prompt),
        ...(options.details ?? []).flatMap((text) => wrap(text, page.width).map(grayLine)),
        field,
      ];
      page.render(lines, {
        focus: lines.length - 1,
        problem: status,
        footer: hints(page.width, "enter confirm", "esc back"),
      });
      const outcome = input.feed((await page.keys()) ?? "");
      if (outcome === "cancel") throw new Cancelled();
      if (outcome === "back") return undefined;
      if (outcome !== "submit") continue;
      const value = input.value.trim() || options.fallback || "";
      if (!value) {
        status = "Type a value, or press esc to go back.";
        continue;
      }
      try {
        await options.submit?.(value);
        return value;
      } catch (error) {
        status = error instanceof Error ? error.message : String(error);
      }
    }
  });
}
