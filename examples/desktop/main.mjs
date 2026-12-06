/**
 * AskSafe desktop template (Electron), run from source:
 *
 *   pnpm --filter @asksafe/desktop-example start -- --project /path/to/asksafe.yaml   (or set ASKSAFE_PROJECT)
 *
 * The @asksafe packages in this repository ship TypeScript sources; tsx compiles them on the fly.
 * Installers use the bundled dist/main.mjs instead (pnpm --filter @asksafe/desktop-example dist).
 */
import { register } from "tsx/esm/api";

register();
await import("./app.mjs");
