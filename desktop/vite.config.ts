import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

/** In `vite serve` only: Vite injects an inline script for hot reload, which the production CSP (correctly) forbids. */
const devNoCspMeta = (): Plugin => ({
  name: "dev-no-csp-meta",
  apply: "serve",
  transformIndexHtml: (html) => html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, ""),
});

export default defineConfig({
  root: path.resolve(__dirname, "src/renderer"),
  base: "./", // packaged app loads index.html from file://
  plugins: [react(), devNoCspMeta()],
  // Prevent Vite from walking up to the root Next.js postcss.config.mjs (@tailwindcss/postcss).
  css: { postcss: { plugins: [] } },
  build: { outDir: path.resolve(__dirname, "dist/renderer"), emptyOutDir: true, sourcemap: false, target: "chrome130" },
  server: { port: 5173, strictPort: true, host: "127.0.0.1" },
});
