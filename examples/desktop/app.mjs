/**
 * AskSafe desktop template (Electron) — the app itself. `main.mjs` runs it from source in this repository;
 * `pnpm bundle` bundles it into dist/main.mjs for installers.
 *
 * Starts the AskSafe REST server inside the app on 127.0.0.1 with a random per-launch token, and shows
 * the browser chat UI in a window. The token is added to the window's requests by the main process,
 * so the page never sees it and other programs on the computer cannot call the local API.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, session, shell } from "electron";
import { findProjectFile, loadProject } from "@asksafe/core";
import { startServer } from "@asksafe/server";
import "@asksafe/db-postgres";

const here = path.dirname(fileURLToPath(import.meta.url));

// The chat UI: shipped as a resource in installers, or the repository's built copy when run from source.
const UI_DIR =
  process.env.ASKSAFE_UI_DIR ??
  (app.isPackaged ? path.join(process.resourcesPath, "web") : path.resolve(here, "../../packages/cli/web"));
const TOKEN_HEADER = "x-asksafe-desktop-token";

function projectArg() {
  const i = process.argv.indexOf("--project");
  return i > 0 ? process.argv[i + 1] : process.env.ASKSAFE_PROJECT;
}

let server;

async function start() {
  let file = findProjectFile(process.cwd(), projectArg());
  if (!file) {
    const r = await dialog.showOpenDialog({
      title: "Open an AskSafe project (asksafe.yaml)",
      filters: [{ name: "AskSafe project", extensions: ["yaml", "yml"] }],
      properties: ["openFile"],
    });
    if (r.canceled || !r.filePaths[0]) return app.quit();
    file = r.filePaths[0];
  }
  if (!existsSync(path.join(UI_DIR, "index.html")))
    throw new Error(`The chat UI is not built (${UI_DIR}). Run: pnpm --filter @asksafe/web build`);

  const project = await loadProject(file);
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(token);
  server = await startServer({
    pack: project.pack,
    config: project.config,
    host: "127.0.0.1",
    port: 0,
    staticDir: UI_DIR,
    identity: (req) => {
      const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ""));
      return given.length === expected.length && timingSafeEqual(given, expected)
        ? os.userInfo().username
        : undefined;
    },
  });

  // Add the token to the window's requests to the local server only.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${server.url}/*`] }, (details, cb) => {
    details.requestHeaders[TOKEN_HEADER] = token;
    cb({ requestHeaders: details.requestHeaders });
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: project.pack.productName,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // Links open in the system browser; the window never navigates away from the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(server.url)) e.preventDefault();
  });
  await win.loadURL(`${server.url}/`);
}

app
  .whenReady()
  .then(start)
  .catch((err) => {
    console.error(`[asksafe] ${err?.stack ?? err}`);
    dialog.showErrorBox("AskSafe could not start", String(err?.message ?? err));
    app.quit();
  });
app.on("window-all-closed", async () => {
  await server?.close().catch(() => undefined);
  app.quit();
});
