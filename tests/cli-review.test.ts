import { afterEach, expect, spyOn, test } from "bun:test";
import { runCli } from "../src/api/cli/main.js";

process.env.XDG_CONFIG_HOME = "/nonexistent/selfbench-test-config";
const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

/** Runs the CLI against a server that accepts anything, returning the requests it sent. */
async function cli(args: string[]) {
  process.env.SELFBENCH_API_URL = "http://selfbench.test";
  process.env.SELFBENCH_API_KEY = "sbk_test";
  const sent: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const { pathname, search } = new URL(String(input));
    sent.push(`${init?.method ?? "GET"} ${pathname}${search}${init?.body ? ` ${init.body}` : ""}`);
    if (pathname.endsWith("/code-review/run") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      return Response.json({ run: { id: body.requestId, status: "queued" } }, { status: 202 });
    }
    if (pathname.includes("/code-review/run/"))
      return Response.json({
        run: { id: pathname.split("/").at(-1), status: "completed", result: { score: { f1: 1 } } },
      });
    return Response.json({});
  }) as typeof fetch);
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await runCli([...args, "--json"]);
    return sent;
  } finally {
    log.mockRestore();
    fetchSpy.mockRestore();
  }
}

test("review commands use the selected workspace, case and separate model keys", async () => {
  const command = (...args: string[]) =>
    cli(["review", ...args, "--org", "bench", "--repo", "team/repo"]);
  const id = "a".repeat(64);
  const base = "/api/orgs/bench/repos/team/repo/code-review";
  const runId = "75120bbf-7684-4030-a1f7-e418614eaa10";
  expect(await cli(["review", "connect", "team/repo", "--org", "bench"])).toEqual([
    'POST /api/orgs/bench/repos {"fullName":"team/repo","list":"code-review"}',
  ]);
  expect(await cli(["review", "disconnect", "team/repo"])).toEqual([
    "DELETE /api/orgs/team/repos/team/repo?list=code-review",
  ]);
  for (const verb of ["approve", "reject"])
    expect(await command(verb, id)).toEqual([`POST ${base}/${verb} {"caseId":"${id}"}`]);
  expect(await command("approve", id, "--revision", id)).toEqual([
    `POST ${base}/approve {"caseId":"${id}","revision":"${id}"}`,
  ]);
  expect(await command("results")).toEqual([`GET ${base}`]);
  expect(
    await command(
      "run",
      id,
      "--model",
      "reviewer",
      "--judge",
      "judge",
      "--credential",
      "a",
      "--judge-credential",
      "b",
      "--second-judge",
      "other",
      "--second-judge-credential",
      "c",
      "--max-cost-usd",
      "2.5",
      "--request-id",
      runId,
      "--confirm-spend",
    ),
  ).toEqual([
    `POST ${base}/run {"requestId":"${runId}","caseId":"${id}","maxCostUsd":2.5,"confirmSpend":true,"reviewer":{"credentialId":"a","model":"reviewer"},"novelJudges":[{"credentialId":"b","model":"judge"},{"credentialId":"c","model":"other"}]}`,
    `GET ${base}/run/${runId}`,
  ]);
  expect(await command("status", runId)).toEqual([`GET ${base}/run/${runId}`]);
  expect(await command("status")).toEqual([`GET ${base}/run`]);
  await expect(
    command("run", id, "--model", "m", "--credential", "a", "--judge", "b", "--second-judge", "c"),
  ).rejects.toThrow("--confirm-spend");
  await expect(
    command(
      "run",
      id,
      "--model",
      "m",
      "--credential",
      "a",
      "--judge",
      "b",
      "--second-judge",
      "c",
      "--max-cost-usd",
      "0",
      "--confirm-spend",
    ),
  ).rejects.toThrow("positive --max-cost-usd");
  await expect(command("run", "bad")).rejects.toThrow("Expected a case ID");
});

test("review dataset lifecycle targets the selected repository and exact run", async () => {
  const command = (...args: string[]) =>
    cli(["review", "dataset", ...args, "--org", "bench", "--repo", "team/repo"]);
  const base = "/api/orgs/bench/repos/team/repo/code-review/dataset";
  const selections = [
    "--reviewer",
    "openai/first@a",
    "--reviewer",
    "anthropic/second@b",
    "--reviewer",
    "google/third@c",
    "--max-cost-usd",
    "3",
  ];
  await expect(command("start", ...selections)).rejects.toThrow("--confirm-model-access");
  expect(await command("start", ...selections, "--confirm-model-access")).toEqual([
    `POST ${base} {"reviewers":[{"model":"openai/first","credentialId":"a"},{"model":"anthropic/second","credentialId":"b"},{"model":"google/third","credentialId":"c"}],"maxCostUsd":3,"scanLimit":10,"confirmModelAccess":true}`,
  ]);
  expect(await command("status")).toEqual([`GET ${base}`]);
  expect(await command("decide", "run", "--accept", "a", "--reject", "b")).toEqual([
    `POST ${base}/decide {"id":"run","accept":["a"],"reject":["b"]}`,
  ]);
  expect(await command("cancel", "run")).toEqual([`POST ${base}/cancel {"id":"run"}`]);
  await expect(command("decide", "run")).rejects.toThrow("Specify");
});
