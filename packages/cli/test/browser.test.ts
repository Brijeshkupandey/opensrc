/**
 * The browser chat app served by `asksafe serve --ui`, driven in Chromium: ask a starter question,
 * see the answer card with table, chart and SQL, open history and the access view.
 * Screenshots are written to docs/screenshots when ASKSAFE_SCREENSHOTS=1.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as Playwright from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX = path.resolve(ROOT, "../../node_modules/.bin/tsx");
const BIN = path.join(ROOT, "src", "bin.ts");
const SHOTS = path.resolve(ROOT, "../../docs/screenshots");
const uiBuilt = existsSync(path.join(ROOT, "web", "index.html"));
let playwright: typeof Playwright | undefined;
try {
  playwright = await import("playwright");
  // The package can be installed without its browser (e.g. on a machine that never ran "playwright install").
  if (!existsSync(playwright.chromium.executablePath())) playwright = undefined;
} catch {
  playwright = undefined;
}

describe.skipIf(!uiBuilt || !playwright)("browser chat app", () => {
  const work = mkdtempSync(path.join(tmpdir(), "asksafe-ui-"));
  const demo = path.join(work, "demo");
  let llm: Server;
  let stopServer: () => void = () => undefined;
  let url = "";

  beforeAll(async () => {
    // Mock model: query orders by region, then submit.
    llm = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { messages: { role: string; content: string | null }[] };
        const tools = json.messages.filter((m) => m.role === "tool");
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
                sql: "SELECT r.REGION_NAME, ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID JOIN REGIONS r ON r.REGION_ID = c.REGION_ID WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '2026-09-01' AND '2026-09-30' GROUP BY r.REGION_NAME ORDER BY REVENUE DESC",
              })
            : tools.length === 1
              ? call("submit_answer", {
                  status: "answered",
                  summary: "Revenue last month (September 2026) by region, highest first.",
                  jobId: (JSON.parse(tools[0]!.content!) as { jobId: string }).jobId,
                  assumptions: ["Last month = 2026-09-01 to 2026-09-30; cancelled orders excluded."],
                  report: {
                    title: "Revenue by region, September 2026",
                    chart: { type: "bar", x: "REGION_NAME", y: ["REVENUE"] },
                  },
                })
              : { role: "assistant", content: "Done." };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
    });
    await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
    const llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`;

    await new Promise<void>((resolve, reject) => {
      const c = spawn(TSX, [BIN, "demo", demo, "--today", "2026-10-22"], { cwd: work });
      c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`demo failed ${code}`))));
    });
    const file = path.join(demo, "asksafe.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        /ai:[\s\S]*?policy:/,
        `ai:\n  provider: openai\n  model: mock\n  baseUrl: ${llmUrl}\npolicy:`,
      ),
    );
    await new Promise<void>((resolve, reject) => {
      const child = spawn(TSX, [BIN, "serve", "--ui", "--port", "0"], { cwd: demo });
      let out = "";
      const onData = (d: Buffer) => {
        out += d.toString();
        const m = /listening on (http:\/\/\S+)/.exec(out);
        if (m) {
          url = m[1]!;
          resolve();
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => reject(new Error(`serve exited ${code}: ${out}`)));
      stopServer = () => child.kill("SIGTERM");
    });
  }, 180_000);

  afterAll(async () => {
    stopServer();
    await new Promise<void>((r) => llm.close(() => r()));
  });

  it("asks a question and shows the answer card", async () => {
    const browser = await playwright!.chromium.launch();
    const save = process.env.ASKSAFE_SCREENSHOTS === "1";
    if (save) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 820 },
        deviceScaleFactor: save ? 2 : 1,
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await page.goto(`${url}/`);
      await page.getByText("What were our sales last month?").waitFor();
      expect(await page.getByTestId("classification-banner").textContent()).toMatch(/Demo data/i);
      if (save) await page.screenshot({ path: path.join(SHOTS, "welcome.png") });

      await page.getByText("What were our sales last month?").click();
      const card = page.getByTestId("answer-card");
      await card.waitFor({ timeout: 60_000 });
      expect(await card.textContent()).toMatch(/Revenue last month/);
      await page.getByTestId("result-chart").waitFor();
      if (save) await page.screenshot({ path: path.join(SHOTS, "answer-chart.png") });

      await page.getByRole("button", { name: /^table$/i }).click();
      expect(await card.textContent()).toMatch(/East|West|North|South|Central/);
      await page.getByRole("button", { name: /^sql$/i }).click();
      expect(await card.textContent()).toMatch(/SELECT r.REGION_NAME/);
      if (save) await page.screenshot({ path: path.join(SHOTS, "answer-sql.png") });

      expect(await page.getByTestId("conversation-title").textContent()).toBe(
        "What were our sales last month",
      );
      await page.getByText("Access & security").click();
      expect(await page.getByTestId("about-view").textContent()).toMatch(/You may seeall region values/);
      if (save) await page.screenshot({ path: path.join(SHOTS, "access.png") });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
