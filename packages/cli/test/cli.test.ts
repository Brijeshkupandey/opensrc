/**
 * End-to-end tests of the `asksafe` command line: demo, init (SQLite and PostgreSQL), project commands,
 * identity rules, an answer from a (mock) OpenAI-compatible model, the REST server and the MCP server.
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX = path.resolve(ROOT, "../../node_modules/.bin/tsx");
const BIN = path.join(ROOT, "src", "bin.ts");
const TODAY = "2026-10-22";
const work = mkdtempSync(path.join(tmpdir(), "asksafe-cli-"));
const demo = path.join(work, "demo");

/** Run the CLI without blocking this process (the mock model server lives here). */
const run = (args: string[], cwd = demo, env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(TSX, [BIN, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: "1", OPENAI_API_KEY: "", ...env },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });

/** A fake OpenAI-compatible model: runs one query, submits the answer, then says it is done. */
let llm: Server;
let llmUrl = "";
beforeAll(async () => {
  llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body) as { messages: { role: string; content: string | null }[] };
      const toolMsgs = json.messages.filter((m) => m.role === "tool");
      let message: Record<string, unknown>;
      if (toolMsgs.length === 0) {
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "run_query",
                arguments: JSON.stringify({
                  sql: "SELECT r.REGION_NAME, COUNT(*) AS ORDERS FROM SALES_ORDERS o JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID JOIN REGIONS r ON r.REGION_ID = c.REGION_ID GROUP BY r.REGION_NAME ORDER BY r.REGION_NAME",
                }),
              },
            },
          ],
        };
      } else if (toolMsgs.length === 1) {
        const jobId = (JSON.parse(toolMsgs[0]!.content!) as { jobId: string }).jobId;
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c2",
              type: "function",
              function: {
                name: "submit_answer",
                arguments: JSON.stringify({
                  status: "answered",
                  summary: "Orders by region are shown below.",
                  jobId,
                }),
              },
            },
          ],
        };
      } else message = { role: "assistant", content: "Done." };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`;
  const r = await run(["demo", demo, "--today", TODAY], work);
  expect(r.code, r.out).toBe(0);
}, 180_000);
afterAll(() => new Promise<void>((r) => llm.close(() => r())));

const useMockModel = () => {
  const file = path.join(demo, "asksafe.yaml");
  const text = readFileSync(file, "utf8").replace(
    /ai:[\s\S]*?policy:/,
    `ai:\n  provider: openai\n  model: mock\n  baseUrl: ${llmUrl}\npolicy:`,
  );
  writeFileSync(file, text);
};

describe("asksafe demo project", () => {
  it("creates a working project with a demo database", async () => {
    for (const f of [
      "asksafe.yaml",
      "policy.json",
      ".gitignore",
      ".env.example",
      "packs/sales/pack.yaml",
      ".asksafe/sales.db",
    ])
      expect(existsSync(path.join(demo, f)), f).toBe(true);
    expect((await run(["validate"])).out).toMatch(/matches SQLite/);
    const ev = await run(["eval", "--reference-only"]);
    expect(ev.code, ev.out).toBe(0);
    expect(ev.out).toMatch(/All unsafe SQL blocked/);
  });

  it("applies row security per user and refuses writes", async () => {
    const sql = "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS";
    expect((await run(["sql", sql, "--user", "ALICE"])).out).toMatch(/\b1\b\s*\n1 rows/);
    expect((await run(["sql", sql, "--user", "CAROL"])).out).toMatch(/\b2\b\s*\n1 rows/);
    expect((await run(["sql", sql, "--user", "MALLORY"])).out).toMatch(
      /not entitled|No access|Not entitled/i,
    );
    const del = await run(["sql", "DELETE FROM CUSTOMERS"]);
    expect(del.code).toBe(1);
    expect(del.out).toMatch(/not allowed/);
    expect((await run(["whoami", "--user", "CAROL"])).out).toMatch(/region: 2, 3/);
  });

  it("answers a question through an OpenAI-compatible model and records it in the audit log", async () => {
    useMockModel();
    const r = await run(["ask", "How many orders per region?", "--sql"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Orders by region are shown below/);
    expect(r.out).toMatch(/East/);
    const json = await run(["ask", "How many orders per region?", "--json", "--user", "ALICE"]);
    const res = JSON.parse(json.out.slice(json.out.indexOf("{")));
    expect(res.status).toBe("answered");
    expect(res.rows).toHaveLength(1); // ALICE sees one region
    expect((await run(["history"])).out).toMatch(/How many orders per region/);
    const audit = await run(["audit-verify"]);
    expect(audit.code).toBe(0);
    expect(audit.out).toMatch(/chain intact/);
  });

  it("refuses --user when the policy does not allow identity override", async () => {
    const policyFile = path.join(demo, "policy.json");
    const original = readFileSync(policyFile, "utf8");
    try {
      writeFileSync(policyFile, JSON.stringify({ ...JSON.parse(original), allowIdentityOverride: false }));
      const r = await run(["sql", "SELECT 1 AS X FROM REGIONS", "--user", "BOB"]);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/--user is not allowed/);
    } finally {
      writeFileSync(policyFile, original);
    }
  });

  it("reports a missing project and a broken policy clearly", async () => {
    expect((await run(["tables"], work)).out).toMatch(/No asksafe.yaml found/);
    const policyFile = path.join(demo, "policy.json");
    const original = readFileSync(policyFile, "utf8");
    try {
      writeFileSync(policyFile, "{ broken");
      const r = await run(["tables"]);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/not valid JSON/);
    } finally {
      writeFileSync(policyFile, original);
    }
  });
});

describe("asksafe init", () => {
  it("drafts a project from a SQLite database", async () => {
    const dir = path.join(work, "init-sqlite");
    const r = await run(
      [
        "init",
        dir,
        "--db",
        "sqlite",
        "--path",
        path.join(demo, ".asksafe", "sales.db"),
        "--id",
        "shop",
        "--name",
        "Shop Assistant",
      ],
      work,
    );
    expect(r.code, r.out).toBe(0);
    const vocab = readFileSync(path.join(dir, "packs", "shop", "vocabulary.yaml"), "utf8");
    expect(vocab).toMatch(/DRAFT/);
    expect(vocab).toMatch(/name: CONTACT_EMAIL[\s\S]*?sensitive: true/);
    expect(readFileSync(path.join(dir, "asksafe.yaml"), "utf8")).toMatch(/apiKey: \$\{OPENAI_API_KEY:-\}/);
    expect((await run(["validate"], dir)).out).toMatch(/matches SQLite/);
    expect((await run(["eval", "--reference-only"], dir)).code).toBe(0);
    // Refuses to overwrite without --force
    expect(
      (await run(["init", dir, "--db", "sqlite", "--path", path.join(demo, ".asksafe", "sales.db")], work))
        .out,
    ).toMatch(/already exists/);
  });

  it.skipIf(!process.env.PG_TEST_URL)(
    "drafts a project from PostgreSQL with the URL kept in the environment",
    async () => {
      const dir = path.join(work, "init-pg");
      // Own schema copied from the demo database, so this test does not depend on other packages' tests.
      const { importSqliteIntoPostgres } = await import("@asksafe/db-postgres");
      await importSqliteIntoPostgres(path.join(demo, ".asksafe", "sales.db"), process.env.PG_TEST_URL!, {
        schema: "asksafe_cli",
        replace: true,
      });
      const env = { DATABASE_URL: process.env.PG_TEST_URL! };
      const r = await run(
        ["init", dir, "--db", "postgres", "--schema", "asksafe_cli", "--id", "pgsales"],
        work,
        env,
      );
      expect(r.code, r.out).toBe(0);
      const project = readFileSync(path.join(dir, "asksafe.yaml"), "utf8");
      expect(project).toMatch(/url: \$\{DATABASE_URL\}/);
      expect(project).not.toMatch(/postgres:\/\//);
      expect((await run(["validate"], dir, env)).out).toMatch(/matches PostgreSQL/);
      expect((await run(["eval", "--reference-only"], dir, env)).code).toBe(0);
      const t = await run(["sql", "SELECT COUNT(*) AS N FROM SALES_ORDERS"], dir, env);
      expect(t.out).toMatch(/1 rows/);
    },
  );
});

describe("asksafe serve", () => {
  const start = (env: Record<string, string>, args: string[] = []) =>
    new Promise<{ url: string; stop: () => void; out: () => string }>((resolve, reject) => {
      const child = spawn(TSX, [BIN, "serve", "--port", "0", ...args], {
        cwd: demo,
        env: { ...process.env, ...env },
      });
      let out = "";
      const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 60_000);
      const onData = (d: Buffer) => {
        out += d.toString();
        const m = /listening on (http:\/\/\S+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve({ url: m[1]!, stop: () => child.kill("SIGTERM"), out: () => out });
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}): ${out}`));
      });
    });

  it("refuses to expose the OS user on a public interface", async () => {
    const r = await run(["serve", "--host", "0.0.0.0", "--port", "0"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Refusing to listen/);
  });

  it("serves the API with JWT identity", async () => {
    useMockModel();
    const secret = "a-very-long-test-secret-of-32-chars!!";
    const srv = await start({ ASKSAFE_JWT_SECRET: secret });
    try {
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = b64({ alg: "HS256" });
      const body = b64({ sub: "CAROL", exp: Math.floor(Date.now() / 1000) + 300 });
      const token = `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
      expect((await fetch(`${srv.url}/api/info`)).status).toBe(401);
      const info = (await (
        await fetch(`${srv.url}/api/info`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        user: string;
        access: string;
      };
      expect(info).toMatchObject({ user: "CAROL", access: "region: 2, 3" });
      const ask = await fetch(`${srv.url}/api/ask`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ question: "How many orders per region?" }),
      });
      const res = (await ask.json()) as { status: string; rows: unknown[] };
      expect(res.status).toBe("answered");
      expect(res.rows).toHaveLength(2);
    } finally {
      srv.stop();
    }
  });
});

describe("asksafe mcp", () => {
  it("serves the guarded tools over MCP", async () => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: TSX,
        args: [BIN, "mcp"],
        cwd: demo,
        env: { ...(process.env as Record<string, string>), AGENT_USER: "ALICE" },
        stderr: "ignore",
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["run_query", "ask_data_agent", "get_business_context"]),
      );
      const r = (await client.callTool({
        name: "run_query",
        arguments: { sql: "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS" },
      })) as { content: { text: string }[] };
      expect(r.content[0]!.text).toMatch(/"N":\s*1\b/);
      const bad = (await client.callTool({
        name: "run_query",
        arguments: { sql: "DROP TABLE CUSTOMERS" },
      })) as {
        content: { text: string }[];
      };
      expect(bad.content[0]!.text).toMatch(/not allowed/);
    } finally {
      await client.close();
    }
  }, 120_000);
});
