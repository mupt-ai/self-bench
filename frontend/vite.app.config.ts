import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const additionalAllowedHosts = (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

export default defineConfig({
  root: "frontend/app",
  // Shared with selfbench.dev: the dari logo and the site icons.
  publicDir: "../public",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../../dist/app",
    emptyOutDir: true,
    chunkSizeWarningLimit: 850,
  },
  server: {
    ...(additionalAllowedHosts.length > 0 ? { allowedHosts: additionalAllowedHosts } : {}),
    proxy: {
      "/v1": process.env.SELFBENCH_VIEW_PROXY ?? "http://127.0.0.1:8080",
      "/api": process.env.SELFBENCH_VIEW_PROXY ?? "http://127.0.0.1:8080",
      "/auth": process.env.SELFBENCH_VIEW_PROXY ?? "http://127.0.0.1:8080",
    },
  },
  preview: {
    ...(additionalAllowedHosts.length > 0 ? { allowedHosts: additionalAllowedHosts } : {}),
  },
});
