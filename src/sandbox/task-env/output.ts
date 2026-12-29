import { RollingOutput } from "../../lib/process.js";
import type { ExecOptions } from "./types.js";

/**
 * Output kept per stream and per trial log. Only its end is read, and stored logs keep at most the
 * last megabyte, while a worker runs many trials at once.
 */
const KEPT_BYTES = 2 * 1024 * 1024;

export function outputTail(text: string): string {
  const kept = new RollingOutput(KEPT_BYTES);
  kept.push(Buffer.from(text));
  return kept.text();
}

/** A command's output: all of it streams to `onOutput`, and its end is kept. */
export function execOutput(onOutput?: ExecOptions["onOutput"]) {
  const kept = {
    stdout: new RollingOutput(KEPT_BYTES),
    stderr: new RollingOutput(KEPT_BYTES),
  };
  return {
    take(stream: "stdout" | "stderr", chunk: string): void {
      kept[stream].push(Buffer.from(chunk));
      onOutput?.(stream, chunk);
    },
    text: (stream: "stdout" | "stderr"): string => kept[stream].text(),
  };
}

/** A trial log's entries, one per line. */
export function rollingLog() {
  const kept = new RollingOutput(KEPT_BYTES);
  let separator = "";
  return {
    add(entry: string): void {
      kept.push(Buffer.from(`${separator}${entry}`));
      separator = "\n";
    },
    text: (): string => kept.text(),
  };
}
