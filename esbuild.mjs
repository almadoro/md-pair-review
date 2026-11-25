import * as esbuild from "esbuild";

const shared = { bundle: true, sourcemap: true, logLevel: "warning" };

await Promise.all([
  esbuild.build({ ...shared, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", platform: "node", format: "cjs", target: "node20", external: ["vscode"] }),
  esbuild.build({ ...shared, entryPoints: ["media/preview.ts"], outfile: "dist/preview.js", platform: "browser", format: "iife", target: "es2022" }),
]);
