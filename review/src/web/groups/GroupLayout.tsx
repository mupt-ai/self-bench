import { GroupScope } from "../evaluation/useEvaluationScope";
import { ScopeLayout } from "../shell/ScopeLayout";

/**
 * One repository group: a repository's Dataset, Run, and Results pages over every member's
 * approved tasks, and its own Public Results and Settings.
 */
export function GroupLayout() {
  return (
    <GroupScope>
      <ScopeLayout
        afterResults={[
          { path: "/releases", label: "Public Results" },
          { path: "/settings", label: "Settings" },
        ]}
      />
    </GroupScope>
  );
}
