import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { shellQuote } from "../../lib/util.js";

export interface ParsedTaskDockerfile {
  readonly baseImage: string;
  readonly instructions: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly workdir?: string;
  readonly user?: string;
}

export interface DeferredCopy {
  readonly localPath: string;
  readonly remotePath: string;
  readonly isDir: boolean;
}

export interface TranslatedDockerfile {
  readonly baseImage: string;
  readonly commands: readonly string[];
  readonly deferredCopies: readonly DeferredCopy[];
  readonly workdir?: string;
  readonly user?: string;
}

const INLINE_COPY_MAX_BYTES = 256 * 1024;

/** Parses a single-stage task Dockerfile into its base image, instructions, env, workdir, and user. */
export function parseTaskDockerfile(dockerfile: string): ParsedTaskDockerfile {
  const instructions: string[] = [];
  let current: string[] = [];
  for (const rawLine of dockerfile.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (current.length === 0 && (trimmed === "" || trimmed.startsWith("#"))) continue;
    if (current.length > 0 && trimmed.startsWith("#")) continue;
    current.push(rawLine.trimEnd());
    if (!trimmed.endsWith("\\")) {
      instructions.push(current.join("\n"));
      current = [];
    }
  }
  if (current.length > 0) instructions.push(current.join("\n"));

  const fromIndexes = instructions
    .map((line, index) => (/^FROM\s+/i.test(line) ? index : -1))
    .filter((index) => index >= 0);
  if (fromIndexes.length === 0) throw new Error("Dockerfile is missing a FROM instruction");
  if (fromIndexes.length > 1) throw new Error("Multi-stage Dockerfiles are not supported");
  const fromLine = instructions[fromIndexes[0] ?? 0] ?? "";
  const fromTokens = fromLine
    .replace(/\\\n/g, " ")
    .split(/\s+/)
    .slice(1)
    .filter((token) => !token.startsWith("--"));
  const baseImage = fromTokens[0];
  if (!baseImage) throw new Error("Dockerfile FROM instruction has no base image");

  const rest = instructions.filter((_, index) => index !== fromIndexes[0]);
  const env: Record<string, string> = {};
  let workdir: string | undefined;
  let user: string | undefined;

  for (const inst of rest) {
    const flat = inst.replace(/\\\n\s*/g, " ").trim();
    const envMatch = /^ENV\s+([\s\S]+)$/i.exec(flat);
    if (envMatch?.[1]) {
      parseEnvInstruction(envMatch[1], env);
      continue;
    }
    const workdirMatch = /^WORKDIR\s+(.+)$/i.exec(flat);
    if (workdirMatch?.[1]) {
      workdir = unquote(workdirMatch[1].trim());
      continue;
    }
    const userMatch = /^USER\s+(.+)$/i.exec(flat);
    if (userMatch?.[1]) {
      user = unquote(userMatch[1].trim());
    }
  }

  return {
    baseImage,
    instructions: rest,
    env,
    ...(workdir ? { workdir } : {}),
    ...(user ? { user } : {}),
  };
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseEnvInstruction(body: string, target: Record<string, string>): void {
  const trimmed = body.trim();
  if (!trimmed.includes("=")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(trimmed);
    if (match?.[1] && match[2] !== undefined) target[match[1]] = unquote(match[2].trim());
    return;
  }
  const pairRe = /([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S*))/g;
  for (const match of trimmed.matchAll(pairRe)) {
    const key = match[1];
    if (!key) continue;
    const value =
      match[2] !== undefined
        ? match[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\")
        : (match[3] ?? match[4] ?? "");
    target[key] = value;
  }
}

/**
 * Translates a task's Dockerfile for Modal JS SDK `dockerfileCommands`:
 * small local `COPY` entries are inlined as base64 `RUN` commands (preserving layer caching);
 * larger local files (e.g. local tarballs) are returned in `deferredCopies` to stage post-start.
 */
export async function translateModalDockerfile(
  dockerfilePath: string,
  contextDir: string,
): Promise<TranslatedDockerfile> {
  const parsed = parseTaskDockerfile(await readFile(dockerfilePath, "utf8"));
  const commands: string[] = [];
  const deferredCopies: DeferredCopy[] = [];
  let cwd = "/";

  for (const inst of parsed.instructions) {
    const flat = inst.replace(/\\\n\s*/g, " ").trim();
    const workdirMatch = /^WORKDIR\s+(.+)$/i.exec(flat);
    if (workdirMatch?.[1]) {
      const next = unquote(workdirMatch[1].trim());
      cwd = next.startsWith("/") ? next : posix.resolve(cwd, next);
      commands.push(inst);
      continue;
    }
    if (!/^COPY\s+/i.test(flat)) {
      commands.push(inst);
      continue;
    }
    const copyParts = parseCopyTokens(flat);
    if (!copyParts || copyParts.fromStage) {
      commands.push(inst);
      continue;
    }
    const dest = copyParts.dest.startsWith("/")
      ? copyParts.dest
      : posix.resolve(cwd, copyParts.dest);
    const destIsDir = copyParts.dest.endsWith("/") || copyParts.sources.length > 1;
    for (const src of copyParts.sources) {
      const localPath = join(contextDir, src);
      const stats = await lstat(localPath).catch(() => undefined);
      if (!stats) {
        commands.push(inst);
        continue;
      }
      if (stats.isFile() && stats.size <= INLINE_COPY_MAX_BYTES) {
        const remote = destIsDir ? posix.join(dest, basename(src)) : dest;
        const b64 = (await readFile(localPath)).toString("base64");
        const mode = (stats.mode & 0o777).toString(8);
        commands.push(
          `RUN mkdir -p ${shellQuote(posix.dirname(remote))} && printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(remote)} && chmod ${mode} ${shellQuote(remote)}`,
        );
      } else if (stats.isDirectory()) {
        const inlined = await inlineSmallDirectory(localPath, dest, commands);
        if (!inlined) deferredCopies.push({ localPath, remotePath: dest, isDir: true });
      } else {
        const remote = destIsDir ? posix.join(dest, basename(src)) : dest;
        deferredCopies.push({ localPath, remotePath: remote, isDir: false });
      }
    }
  }

  return {
    baseImage: parsed.baseImage,
    commands,
    deferredCopies,
    ...(parsed.workdir ? { workdir: parsed.workdir } : {}),
    ...(parsed.user ? { user: parsed.user } : {}),
  };
}

async function inlineSmallDirectory(
  localDir: string,
  remoteDir: string,
  commands: string[],
): Promise<boolean> {
  const files: Array<{ rel: string; data: Buffer; mode: string }> = [];
  let total = 0;
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) return false;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (stats.isDirectory()) {
        if (!(await walk(full, rel))) return false;
      } else if (stats.isFile()) {
        total += stats.size;
        if (total > INLINE_COPY_MAX_BYTES) return false;
        files.push({ rel, data: await readFile(full), mode: (stats.mode & 0o777).toString(8) });
      }
    }
    return true;
  };
  if (!(await walk(localDir, ""))) return false;
  for (const file of files) {
    const remote = posix.join(remoteDir, file.rel);
    commands.push(
      `RUN mkdir -p ${shellQuote(posix.dirname(remote))} && printf %s ${shellQuote(file.data.toString("base64"))} | base64 -d > ${shellQuote(remote)} && chmod ${file.mode} ${shellQuote(remote)}`,
    );
  }
  return true;
}

function parseCopyTokens(
  flat: string,
): { sources: string[]; dest: string; fromStage: boolean } | undefined {
  const body = flat.replace(/^COPY\s+/i, "").trim();
  const tokens = body.match(/"[^"]*"|'[^']*'|\S+/g);
  if (!tokens || tokens.length < 2) return undefined;
  let fromStage = false;
  const args: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("--from=")) {
      fromStage = true;
    } else if (!token.startsWith("--")) {
      args.push(unquote(token));
    }
  }
  if (args.length < 2) return undefined;
  const dest = args.at(-1);
  if (!dest) return undefined;
  return { sources: args.slice(0, -1), dest, fromStage };
}
