import type React from "react";
import { Navigate } from "react-router";
import { useOrg } from "../shell/SiteLayout";

/** Shows its pages only in a workspace that may release; any other is sent to its repositories. */
export function ReleaseGate({ children }: { children: React.ReactNode }) {
  const { org } = useOrg();
  return org.canRelease === true ? children : <Navigate to="/repos" replace />;
}
