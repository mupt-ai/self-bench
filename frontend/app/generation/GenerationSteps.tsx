export function GenerationSteps({
  step,
  firstStep,
  secondStep = "Configure Generation",
}: {
  step: 1 | 2;
  firstStep: string;
  secondStep?: string;
}) {
  return (
    <ol
      aria-label="Generation Steps"
      className="mx-4 mb-6 flex gap-6 border-b border-border py-4 text-sm font-medium sm:mx-6"
    >
      {[firstStep, secondStep].map((label, index) => (
        <li
          key={label}
          className={step === index + 1 ? "text-foreground" : "text-muted-foreground"}
          aria-current={step === index + 1 ? "step" : undefined}
        >
          {index + 1}. {label}
        </li>
      ))}
    </ol>
  );
}
