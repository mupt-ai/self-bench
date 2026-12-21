import type { ServerResponse } from "node:http";
import type { ArtifactStore } from "../../artifacts/index.js";
import { evaluationPrefix, type getEvaluation } from "../../evaluation/store.js";
import { sendJson } from "../http.js";

/** Serves one of a run's trials' stored files, `?name=`, as a download. */
export async function sendArtifact(
  artifacts: ArtifactStore,
  run: NonNullable<Awaited<ReturnType<typeof getEvaluation>>>,
  url: URL,
  response: ServerResponse,
) {
  const name = url.searchParams.get("name") ?? "";
  const bytes = run.trials.some((trial) => trial.artifacts.includes(name))
    ? await artifacts.getByKey(`${evaluationPrefix(run, run.id)}artifacts/${name}`)
    : undefined;
  if (!bytes) {
    sendJson(response, 404, { error: "Artifact not found" });
    return;
  }
  response.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
    "content-disposition": "attachment; filename=solver-artifact.txt",
  });
  response.end(bytes);
}
