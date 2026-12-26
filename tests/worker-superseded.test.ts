import { expect, test } from "bun:test";
import { supersededCheck } from "../src/temporal/superseded.js";

/** Runs one check for each thing the API says in turn: a commit, or an error. */
async function answers(said: (string | Error)[]): Promise<boolean[]> {
  let next: string | Error = "";
  const fetchFn = (async () => {
    if (next instanceof Error) throw next;
    return Response.json({ ok: true, commit: next });
  }) as unknown as typeof fetch;
  const check = supersededCheck("mine", "https://app.selfbench.test", fetchFn);
  const results: boolean[] = [];
  for (next of said) results.push(await check());
  return results;
}

test("a worker retires once the API has moved on from its release", async () => {
  const down = new Error("unreachable");
  expect(await answers(["mine", "newer", down, "newer"])).toEqual([false, false, false, true]);
  // One stray answer while traffic shifts is not a new release.
  expect(await answers(["mine", "newer", "mine", "newer"])).toEqual([false, false, false, false]);
});

test("a worker newer than the API is not retired by it", async () => {
  expect(await answers(["older", "older", "mine", "mine"])).toEqual([false, false, false, false]);
});
