import type { ArtifactStore } from "../../artifacts/index.js";
import type {
  ArtifactRef,
  AuthoredTask,
  Candidate,
  RunRequest,
  TaskImages,
} from "../../contracts/index.js";
import type { TaskImageBuilder } from "../images/builder.js";
import { withHeartbeats } from "./helpers.js";

export interface BakeTaskImagesInput {
  readonly run: RunRequest;
  readonly candidate: Candidate;
  readonly task: AuthoredTask;
  readonly baseImage: string;
  readonly gate: ArtifactRef;
}

/** Bakes final `agent` and `verifier` images `FROM <baseImage>` once a candidate is accepted. */
export async function bakeTaskImages(
  store: ArtifactStore,
  input: BakeTaskImagesInput,
  builder?: TaskImageBuilder,
): Promise<TaskImages | undefined> {
  if (!builder?.bakeImages) return undefined;
  const bake = builder.bakeImages.bind(builder);
  return await withHeartbeats(`baking final images for ${input.task.taskId}`, (signal) =>
    bake(
      store,
      {
        runId: input.run.runId,
        candidateId: input.candidate.candidateId,
        baseImage: input.baseImage,
        gate: input.gate,
        prefix: `runs/${input.run.runId}/verify/${input.candidate.candidateId}/final-bake`,
      },
      signal,
    ),
  );
}
