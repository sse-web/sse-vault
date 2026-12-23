// Bundles the main process and the preload script (types are erased; `electron` stays external).
import { build } from "esbuild";

const common = { bundle: true, platform: "node", format: "cjs", target: "node20", sourcemap: false, external: ["electron"], logLevel: "info" };
await build({ ...common, entryPoints: ["src/main/index.ts"], outfile: "dist/main/index.js" });
// The sandboxed preload may only require("electron"): everything else must be bundled in.
await build({ ...common, entryPoints: ["src/preload/index.ts"], outfile: "dist/preload/index.js" });
