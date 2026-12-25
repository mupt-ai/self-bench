import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { PrSelectionList } from "../generation/PrSelectionList";
import { useMergedPrList } from "../generation/useMergedPrList";
import { Notice } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";

export function ReviewPrPicker({
  selected,
  onChange,
  limit,
  busy = false,
}: {
  selected: Set<number>;
  onChange: (next: Set<number>) => void;
  limit: number;
  busy?: boolean;
}) {
  const { org } = useOrg();
  const { label } = useEvaluationScope();
  const listing = useMergedPrList(org.login, label);
  return (
    <>
      {selected.size > limit && <Notice>Select up to {limit} pull requests.</Notice>}
      <PrSelectionList
        {...listing}
        selected={selected}
        started={new Set()}
        busy={busy}
        onToggle={(number) => {
          const next = new Set(selected);
          if (next.has(number)) next.delete(number);
          else next.add(number);
          onChange(next);
        }}
      />
    </>
  );
}
