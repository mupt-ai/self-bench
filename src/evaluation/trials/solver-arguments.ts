import type { HarborEnvironment } from "../../contracts/config/providers.js";
import type { Harness } from "../../gateway/routing.js";
import type { NativeTrialOptions } from "../../harnesses/native/trial-runner.js";
import { conditionArguments, type RunCondition } from "../conditions.js";
import type { SolverTrial } from "./gateway.js";

/** Native trial options for a trial's solver, as its route resolved it (`gatewayTrial`). */
export function solverTrialOptions(
  taskPath: string,
  jobsPath: string,
  solver: Pick<SolverTrial, "agent" | "model" | "agentArguments">,
  environment: HarborEnvironment,
  extraAllowedHosts: readonly string[] = [],
  verifierEnv: readonly string[] = [],
  applied?: {
    condition: RunCondition | undefined;
    harness: Harness;
    disableVerification?: boolean;
  },
): Omit<NativeTrialOptions, "env"> {
  return {
    taskPath,
    jobsPath,
    jobName: "solver",
    environment,
    agent: solver.agent,
    model: solver.model,
    agentArguments: solver.agentArguments,
    extraAllowedHosts,
    verifierEnv,
    conditionArguments: applied ? conditionArguments(applied.condition, applied.harness) : [],
    ...(applied?.disableVerification ? { disableVerification: true } : {}),
  };
}
