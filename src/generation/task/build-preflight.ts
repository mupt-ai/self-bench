import { runCommand } from "../../lib/process.js";

/** Author feedback only: these are likely toolchain mismatches, not compiler invariants. */
export async function buildPreflight(
  dockerfile: string,
  repo?: { repository: string; base: string },
): Promise<string[]> {
  const errors = new Set<string>();
  const allowed = new Set(
    Array.from(
      dockerfile.matchAll(/^\s*# selfbench-allow ([\w-]+):[ \t]+\S/gm),
      (match) => match[1],
    ),
  );
  function flag(rule: string, message: string) {
    if (!allowed.has(rule))
      errors.add(
        `Dockerfile: ${message} If intentional, explain why in a comment: # selfbench-allow ${rule}: <reason>`,
      );
  }

  let modernTbb = false;
  let checkTbb = false;
  let separateUpdate = false;
  const lines = dockerfile
    .replace(/^[ \t]*#.*\r?\n/gm, "")
    .replace(/\\\r?\n/g, " ")
    .split("\n");
  for (const line of lines) {
    const image = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i.exec(line)?.[1];
    if (image) {
      modernTbb =
        /(?:^|\/)(?:ubuntu:(?:22\.04|jammy|24\.04|noble)|debian:(?:12|bookworm|13|trixie))(?:[-@.]|$)/.test(
          image,
        );
      separateUpdate = false;
      continue;
    }
    if (!/^\s*RUN\s/i.test(line)) continue;
    if (/\bcmake\s+--install\s+[^;&|]*?\s--quiet\b/.test(line)) {
      flag(
        "cmake-quiet",
        "Older CMake versions reject cmake --install --quiet. Remove --quiet or redirect stdout.",
      );
    }
    const update = /\bapt(?:-get)?\s+update\b/.test(line);
    if (/\bapt(?:-get)?\s+install\b/.test(line)) {
      if (separateUpdate && !update)
        flag(
          "apt-layers",
          "Run apt-get update && apt-get install in the same RUN so a cached package index cannot point at removed versions.",
        );
      if (modernTbb && /\blibtbb-dev\b/.test(line)) checkTbb = true;
    }
    if (update) separateUpdate = true;
  }
  if (checkTbb && repo) {
    const result = await runCommand(
      "git",
      ["-C", repo.repository, "grep", "-qF", "tbb_stddef.h", repo.base, "--", "*FindTBB.cmake"],
      { allowFailure: true },
    );
    if (result.exitCode === 0)
      flag(
        "legacy-tbb",
        "This revision's FindTBB.cmake references tbb_stddef.h, missing from modern libtbb-dev (oneTBB). Check the repository's CI and use compatible legacy TBB headers and libraries if required.",
      );
  }
  return [...errors];
}
