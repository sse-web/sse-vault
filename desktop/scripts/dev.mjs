// Development: Vite dev server + Electron. Vault server: SSE_VAULT_API_BASE=http://127.0.0.1:3000 (http is only accepted for loopback, and only when unpackaged).
import { spawn } from "node:child_process";
import { createServer } from "vite";
import { build } from "esbuild";

await build({ bundle: true, platform: "node", format: "cjs", target: "node20", external: ["electron"], entryPoints: ["src/main/index.ts"], outfile: "dist/main/index.js" });
await build({ bundle: true, platform: "node", format: "cjs", target: "node20", external: ["electron"], entryPoints: ["src/preload/index.ts"], outfile: "dist/preload/index.js" });
const server = await createServer({ configFile: "vite.config.ts" });
await server.listen();
const electron = (await import("electron")).default;
const child = spawn(electron, ["."], { stdio: "inherit", env: { ...process.env, VITE_DEV_SERVER_URL: "http://127.0.0.1:5173" } });
child.on("exit", async () => { await server.close(); process.exit(0); });
