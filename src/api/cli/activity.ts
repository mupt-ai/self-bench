import { setTimeout } from "node:timers/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  ACTIVITY_INTERVAL_MS,
  type ActivityFeed,
  jobType,
  type RunningJob,
} from "../../contracts/activity.js";
import { requestJson } from "./api-client.js";
import { org } from "./args.js";
import { print, table } from "./output.js";

const plain = (text: string) => stripVTControlCharacters(text).replace(/\p{Cc}/gu, " ");

function details(job: RunningJob) {
  switch (job.kind) {
    case "evaluation":
      return job.reason ? `${job.model} · ${job.reason}` : job.model;
    case "task":
      return `${job.runId}/${job.taskId}`;
    case "environment":
      return `${job.environment} · ${job.taskId}`;
    case "suggestions":
      return job.jobId;
    default:
      return ("detail" in job && job.detail) || ("runId" in job && job.runId) || job.id;
  }
}

function progress(job: RunningJob) {
  switch (job.kind) {
    case "evaluation":
      return job.state === "running"
        ? `${job.active} active · ${job.done}/${job.total} done`
        : `${job.state} · ${job.done}/${job.total} done`;
    case "generation":
      return job.phase;
    case "task":
      return job.stage;
    default:
      return "running";
  }
}

export function activityTable(workspace: string, { jobs, incomplete }: ActivityFeed) {
  const count = incomplete ? `${jobs.length} verified` : String(jobs.length);
  const lines = [
    `Running Now · ${plain(workspace)} · ${count} ${jobs.length === 1 ? "job" : "jobs"}`,
  ];
  if (incomplete) lines.push("Some background jobs couldn’t be checked.");
  if (jobs.length)
    lines.push(
      table(jobs, [
        ["BENCHMARK", (job) => plain(job.name)],
        ["JOB TYPE", (job) => plain(jobType(job))],
        ["DETAILS", (job) => plain(details(job))],
        ["PROGRESS", (job) => plain(progress(job))],
      ]),
    );
  else if (!incomplete) lines.push("No active jobs.");
  return lines.join("\n");
}

export async function activityCommand(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { org: { type: "string" }, json: { type: "boolean" }, watch: { type: "boolean" } },
  });
  const workspace = org(values);
  const path = `/api/orgs/${encodeURIComponent(workspace)}/activity`;
  for (;;) {
    const reply = await requestJson(path);
    if (!Array.isArray(reply.jobs) || typeof reply.incomplete !== "boolean")
      throw new Error("Invalid activity response");
    const feed: ActivityFeed = { jobs: reply.jobs, incomplete: reply.incomplete };
    if (values.watch && (values.json || !process.stdout.isTTY)) {
      console.log(JSON.stringify(reply));
    } else {
      if (values.watch && process.env.TERM !== "dumb") console.clear();
      print(values, reply, () => activityTable(workspace, feed));
    }
    if (!values.watch) return;
    await setTimeout(ACTIVITY_INTERVAL_MS);
  }
}
