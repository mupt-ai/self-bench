import { type DatasetScope, discoverySources } from "./types.js";

/** Why a requested scope cannot be frozen, or undefined when it can. Shared by the API and freeze. */
export function scopeProblem(scope: DatasetScope): string | undefined {
  const int = (n: number, min: number, max: number) =>
    Number.isSafeInteger(n) && n >= min && n <= max;
  if (!/^[\w-]+\/[\w.-]+$/.test(scope.repository) || /\/\.{1,2}$/.test(scope.repository))
    return "Invalid repository";
  if (!int(scope.githubId, 1, Number.MAX_SAFE_INTEGER)) return "Invalid repository identity";
  if (!scope.sources.length || new Set(scope.sources).size !== scope.sources.length)
    return "Choose at least one discovery source once";
  if (!scope.sources.every((s) => discoverySources.includes(s))) return "Unknown discovery source";
  const frozen = scope.sources.includes("frozen");
  if (frozen && !scope.pullNumbers.length) return "The frozen source needs PR numbers";
  if (!frozen && scope.pullNumbers.length) return "PR numbers need the frozen source";
  if (
    !scope.pullNumbers.every((n) => int(n, 1, Number.MAX_SAFE_INTEGER)) ||
    new Set(scope.pullNumbers).size !== scope.pullNumbers.length ||
    scope.pullNumbers.length > 50
  )
    return "Frozen PR numbers must be unique positive numbers, at most 50";
  if (!int(scope.scanLimit, 1, 200)) return "Scan limit must be between 1 and 200";
  if (!int(scope.concurrency, 1, 8)) return "Concurrency must be between 1 and 8";
  if (typeof scope.verify !== "boolean") return "Verify must be true or false";
  return undefined;
}
