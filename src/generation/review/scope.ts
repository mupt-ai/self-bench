import {
  VALIDATION_BATCH_LIMIT,
  validationModelVendor,
} from "../../code-review/validation/contracts.js";
import type { DatasetScope } from "./types.js";

export function scopeProblem(scope: DatasetScope): string | undefined {
  if (scope.protocol !== "validationbench-v1")
    return "Only Validation Bench dataset generation is supported.";
  if (
    !/^[\w-]+\/[\w.-]+$/.test(scope.repository) ||
    /\/\.{1,2}$/.test(scope.repository) ||
    !Number.isSafeInteger(scope.githubId) ||
    scope.githubId < 1
  )
    return "Invalid repository identity.";
  if (
    !Number.isSafeInteger(scope.scanLimit) ||
    scope.scanLimit < 1 ||
    scope.scanLimit > VALIDATION_BATCH_LIMIT
  )
    return `Choose a scan limit between 1 and ${VALIDATION_BATCH_LIMIT}.`;
  if (
    scope.maxCostUsd !== undefined &&
    (!Number.isFinite(scope.maxCostUsd) || scope.maxCostUsd <= 0 || scope.maxCostUsd > 1_000_000)
  )
    return "Set a positive model spend cap.";
  const vendors = scope.reviewers.map(({ model }) => validationModelVendor(model));
  if (vendors.length !== 3 || !vendors.every(Boolean) || new Set(vendors).size !== 3)
    return "Choose three models from different underlying vendors.";
  return undefined;
}
