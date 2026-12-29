import React from "react";
import { AgentSetupDialog } from "./AgentSetupDialog";
import { SetupDialog } from "./SetupDialog";
import { SetupUnavailable } from "./SetupRows";
import type { useSetupStatus } from "./SetupStatus";

/** First-run setup: the prompt for a coding agent, or, when asked for, the steps to do by hand. */
export function SetupPopup({
  org,
  setup,
}: {
  org: string;
  setup: ReturnType<typeof useSetupStatus>;
}) {
  const [manual, setManual] = React.useState(false);
  if (!manual)
    return (
      <AgentSetupDialog org={org} onManual={() => setManual(true)} onClose={setup.closeDialog} />
    );
  if (!setup.credentials)
    return (
      <SetupUnavailable
        error={setup.error}
        onRetry={() => void setup.refresh()}
        onClose={setup.closeDialog}
      />
    );
  return (
    <SetupDialog
      org={org}
      credentials={setup.credentials}
      canManage={setup.canManage}
      subscriptions={setup.subscriptions}
      dockerSandbox={setup.dockerSandbox}
      refresh={setup.refresh}
      onAgent={() => setManual(false)}
      onClose={setup.closeDialog}
    />
  );
}
