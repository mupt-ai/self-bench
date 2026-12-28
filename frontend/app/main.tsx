import React from "react";
import { createRoot } from "react-dom/client";
import { startTelemetry } from "../shared/lib/telemetry";
import "./theme.css";
import { WebApp } from "./WebApp";

startTelemetry("app");

const root = document.getElementById("root");
if (!root) {
  throw new Error("review root is missing");
}

createRoot(root).render(
  <React.StrictMode>
    <WebApp />
  </React.StrictMode>,
);
