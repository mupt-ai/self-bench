import { flag, list, type Values } from "./args.js";

/** `run regrade`'s flags as the request body: the trials, the current task, and the credentials. */
export function regradeBody(values: Values) {
  const trials = list(values, "trial").map((raw) => {
    if (!/^\d+$/.test(raw)) throw new Error(`invalid trial index: ${raw}`);
    return Number(raw);
  });
  const sandbox = flag(values, "sandbox-credential");
  const judge = flag(values, "judge-credential");
  return {
    ...(trials.length > 0 ? { trials } : {}),
    ...(values["current-task"] ? { currentTask: true } : {}),
    ...(sandbox ? { sandboxCredentialId: sandbox } : {}),
    ...(judge ? { judgeCredentialId: judge } : {}),
  };
}
