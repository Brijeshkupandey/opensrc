/**
 * Bundles the desktop app (app.mjs + the @asksafe packages, compiled from TypeScript) into dist/main.mjs,
 * so installers need no TypeScript tooling. Run: pnpm --filter @asksafe/desktop-example bundle
 */
import { build } from "esbuild";

await build({
  entryPoints: ["app.mjs"],
  outfile: "dist/main.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Native or optional modules stay external: electron is provided by the runtime; the others are optional.
  external: ["electron", "pg-native", "oracledb", "@github/copilot-sdk"],
  banner: {
    js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
  },
  logLevel: "info",
});
