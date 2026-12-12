export interface BenchmarkPoint {
  id: string;
  /** Most recent run that contributed a scored attempt to this point. */
  runId: string;
  /** Every run that contributed a scored attempt to this point, newest first. */
  runIds?: string[];
  /** Exact `trial` query param when the point comes from a single scored attempt. */
  attemptParam?: string;
  name: string;
  /** The model's display name, without the reasoning level `name` adds. */
  modelLabel: string;
  /** The model's vendor, as a release names it, or `custom` for a custom endpoint's model. */
  provider: string;
  /** The model as a release names it, "vendor/model", or a custom endpoint's typed name. */
  model: string;
  /** The recorded reasoning level, or "default" when none was recorded. */
  thinking: string;
  harness: string;
  accuracy: number;
  meanScore?: number;
  cost: number;
  /** Mean wall-clock minutes per task, over the tasks whose trial was timed. */
  minutes?: number;
  tasks: number;
  graded?: number;
  attempted?: number;
  errors?: number;
  unpriced?: number;
  datasetKey: string;
}
export function dollars(value: number): string {
  return `$${value.toFixed(value < 0.01 ? 4 : value < 1 ? 3 : 2)}`;
}
