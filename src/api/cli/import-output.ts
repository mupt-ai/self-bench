import { readFile } from "node:fs/promises";
import { requestJson } from "./api-client.js";
import { flag, list, parse, positional, scopePath } from "./args.js";
import { print } from "./output.js";

/**
 * `run import-output ID S --trial N --file PATH=LOCAL [--file ...] --source LABEL`: gives a
 * finished trial that never saved its agent's output the text of local files, as `PATH` under the
 * agent's artifacts, so `run regrade` can grade it.
 */
export async function importOutputCommand(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, {
    trial: { type: "string" },
    file: { type: "string", multiple: true },
    source: { type: "string" },
  });
  const trial = flag(values, "trial");
  if (!trial || !/^\d+$/.test(trial)) throw new Error("--trial N (a trial's position) is required");
  const source = flag(values, "source");
  if (!source) throw new Error("--source LABEL (where the text came from) is required");
  const pairs = list(values, "file");
  if (pairs.length === 0) throw new Error("--file PATH=LOCAL_FILE is required (repeatable)");
  const files: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1 || at === pair.length - 1)
      throw new Error(`invalid --file ${pair}: use PATH=LOCAL_FILE`);
    files[pair.slice(0, at)] = await readFile(pair.slice(at + 1), "utf8");
  }
  const id = encodeURIComponent(positional(positionals, 0, "evaluation ID"));
  const path = `${scopePath(values)}/evaluations/${id}/trials/${trial}/output`;
  print(values, await requestJson(path, "PUT", { files, source }));
}
