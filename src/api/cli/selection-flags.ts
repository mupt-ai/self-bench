import { randomUUID } from "node:crypto";
import { LOCAL_DOCKER_SANDBOX } from "../../contracts/config/providers.js";
import { flag, list, taskRef, type Values } from "./args.js";

/**
 * A batch body from `run create`'s flags: each `--model` on `--credential` (managed models by
 * default) with its `--harness`es, on `--sandbox` (managed by default) and its credential.
 */
export function selectionFromFlags(values: Values): Record<string, unknown> {
  const models = list(values, "model");
  if (models.length === 0) throw new Error("run create needs --model (repeat it to run several)");
  const harnesses = list(values, "harness");
  const thinking = flag(values, "thinking");
  const judge = flag(values, "judge-credential");
  const tasks = list(values, "task").map(taskRef);
  const credentialId = flag(values, "credential") ?? "managed-model";
  const sandbox = flag(values, "sandbox") ?? "managed";
  return {
    id: randomUUID(),
    models: models.map((catalogId) => ({
      catalogId,
      credentialId,
      ...(thinking ? { thinking } : {}),
      harnesses: harnesses.length ? harnesses : ["pi"],
    })),
    sandbox,
    sandboxCredentialId:
      flag(values, "sandbox-credential") ??
      // Docker runs on the deployment's own daemon and names no credential.
      (sandbox === "docker" ? LOCAL_DOCKER_SANDBOX : "managed-sandbox"),
    ...(values["skip-completed"] === true ? { skipCompleted: true } : {}),
    ...(tasks.length ? { tasks } : {}),
    ...(judge ? { judgeCredentialId: judge } : {}),
  };
}
