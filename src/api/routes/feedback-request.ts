import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { TaskRecord } from "../../db/tasks.js";
import { readTaskAudit } from "../../evaluation/summaries/task-audit.js";
import { addSteeringNote } from "../../generation/pipeline/steering.js";
import { MAX_FEEDBACK_LENGTH } from "../../generation/tasks/feedback-limit.js";
import { MAX_DRAFT_BYTES } from "../../generation/tasks/uploaded-draft.js";
import { readBody, sendJson } from "../http.js";

const bodySchema = z.object({
  feedback: z.string().trim().min(1).max(MAX_FEEDBACK_LENGTH),
  generation: z.unknown().optional(),
  /** The task's files as GET …/draft gives them, base64, edited by the person. */
  draft: z.base64().optional(),
});

const BODY_LIMIT = Math.ceil((MAX_DRAFT_BYTES * 4) / 3) + 64 * 1024;

export async function feedbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  artifacts: ArtifactStore,
  findTask: () => Promise<TaskRecord | undefined>,
  author: string,
  auto: boolean,
) {
  try {
    const raw = z
      .object({
        feedback: z.string().optional(),
        fromAudit: z.boolean().optional(),
        deferGeneration: z.boolean().optional(),
        generation: z.unknown().optional(),
        draft: z.string().optional(),
      })
      .parse(JSON.parse((await readBody(request, BODY_LIMIT)).toString("utf8")));
    const task = await findTask();
    if (!task) {
      sendJson(response, 404, { error: "task not found" });
      return;
    }
    if (raw.fromAudit) {
      const { audit } = await readTaskAudit(artifacts, {
        repoId: task.repoId,
        runId: task.runId,
        taskId: task.taskId,
      });
      if (!audit) {
        sendJson(response, 409, {
          error:
            "this task has no audit yet; run sbench task audit TASK --model ID --credential ID --wait",
        });
        return;
      }
      raw.feedback = [
        raw.feedback,
        `A fairness audit of this task (verdict: ${audit.verdict}) found:

${audit.text}`,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    const body = bodySchema.parse(raw);
    // Reading an audit may take longer than the remaining generation.
    const current = raw.fromAudit ? await findTask() : task;
    if (!current || current.id !== task.id) {
      sendJson(response, 404, { error: "task not found" });
      return;
    }
    if (current.pipelineStatus !== "in_progress") {
      if (auto && raw.deferGeneration) {
        sendJson(response, 200, { action: "generation-required" });
        return;
      }
      return { body, task: current };
    }
    if (!auto || body.draft !== undefined) {
      sendJson(response, 409, { error: "Wait for this task's generation to finish." });
      return;
    }
    const note = await addSteeringNote(artifacts, task, { feedback: body.feedback, author });
    // Artifact storage and task settlement cannot commit atomically. Never promise
    // delivery or start a duplicate revision if the author finished during the write.
    const after = await findTask();
    if (after?.id !== current.id || after.pipelineStatus !== "in_progress") {
      sendJson(response, 409, {
        error:
          "Generation finished while saving feedback. Check the task and its notes before revising.",
      });
      return;
    }
    sendJson(response, 201, { action: "steer", note });
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    sendJson(response, 400, {
      error: `Write your feedback, in at most ${MAX_FEEDBACK_LENGTH.toLocaleString("en-US")} characters.`,
    });
  }
}
