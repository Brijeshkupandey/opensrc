/**
 * Desktop template end to end: launch Electron with a demo project and a mock model, ask a question in
 * the window, and check that the local API refuses callers without the per-launch token.
 * Needs a display (on Linux CI: xvfb-run).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron, type ElectronApplication } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO = path.resolve(ROOT, "../..");
const TSX = path.join(REPO, "node_modules/.bin/tsx");
const CLI = path.join(REPO, "packages/cli/src/bin.ts");
const uiBuilt = existsSync(path.join(REPO, "packages/cli/web/index.html"));
const hasDisplay = process.platform !== "linux" || !!process.env.DISPLAY;
/** The unpacked app from `pnpm dist:dir` (Linux), when it has been built. */
const PACKAGED = process.env.ASKSAFE_PACKAGED_APP ?? path.join(ROOT, "release", "linux-unpacked", "asksafe");
const variants = [
  { name: "from source", packaged: false },
  ...(process.platform === "linux" && existsSync(PACKAGED) ? [{ name: "packaged app", packaged: true }] : []),
];

describe.skipIf(!uiBuilt || !hasDisplay).each(variants)("desktop template ($name)", ({ packaged }) => {
  const work = mkdtempSync(path.join(tmpdir(), "asksafe-desktop-"));
  const demo = path.join(work, "demo");
  let llm: Server;
  let app: ElectronApplication;

  beforeAll(async () => {
    llm = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const tools = (JSON.parse(body) as { messages: { role: string; content: string }[] }).messages.filter(
          (m) => m.role === "tool",
        );
        const call = (name: string, args: unknown) => ({
          role: "assistant",
          content: null,
          tool_calls: [
            { id: `c${tools.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        });
        const message =
          tools.length === 0
            ? call("run_query", {
                sql: "SELECT SEGMENT, COUNT(*) AS CUSTOMERS FROM CUSTOMERS GROUP BY SEGMENT ORDER BY SEGMENT",
              })
            : tools.length === 1
              ? call("submit_answer", {
                  status: "answered",
                  summary: "Customers by segment.",
                  jobId: (JSON.parse(tools[0]!.content) as { jobId: string }).jobId,
                })
              : { role: "assistant", content: "Done." };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
    });
    await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
    await new Promise<void>((resolve, reject) => {
      const c = spawn(TSX, [CLI, "demo", demo, "--today", "2026-10-22"], { cwd: work });
      c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`demo failed: ${code}`))));
    });
    const file = path.join(demo, "asksafe.yaml");
    const llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`;
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        /ai:[\s\S]*?policy:/,
        `ai:\n  provider: openai\n  model: mock\n  baseUrl: ${llmUrl}\npolicy:`,
      ),
    );
    const sandbox = process.platform === "linux" ? ["--no-sandbox"] : [];
    app = await electron.launch({
      ...(packaged
        ? { executablePath: PACKAGED, args: ["--project", file, ...sandbox] }
        : { args: [path.join(ROOT, "main.mjs"), "--project", file, ...sandbox] }),
      cwd: ROOT,
      env: { ...(process.env as Record<string, string>), ELECTRON_ENABLE_LOGGING: "0" },
    });
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((r) => llm.close(() => r()));
  });

  it("answers in the window and keeps the local API private", async () => {
    const win = await app.firstWindow();
    await win.getByText("What were our sales last month?").waitFor({ timeout: 60_000 });
    expect(await win.title()).toBe("Sales Assistant");
    await win.getByText("Which carrier delivers late most often?").click();
    const card = win.getByTestId("answer-card");
    await card.waitFor({ timeout: 60_000 });
    expect(await card.textContent()).toMatch(/Customers by segment/);
    await win.getByRole("button", { name: /^table$/i }).click();
    expect(await card.textContent()).toMatch(/Enterprise/);

    // Another program on the computer cannot use the API without the window's token.
    const base = new URL(win.url()).origin;
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${base}/api/info`)).status).toBe(401);
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    if (process.env.ASKSAFE_SCREENSHOTS === "1")
      await win.screenshot({ path: path.join(REPO, "docs/screenshots/desktop.png") });
  });
});
