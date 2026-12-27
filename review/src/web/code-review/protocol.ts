import { VALIDATIONBENCH_PROTOCOL } from "../../../../src/code-review/scoring";

// An explicit marker is required; older saved records must never be reinterpreted.
export const isCurrentReview = (record: object) =>
  "protocol" in record && record.protocol === VALIDATIONBENCH_PROTOCOL;
