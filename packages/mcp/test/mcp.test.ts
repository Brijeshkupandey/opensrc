import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const ROOT = path.resolve(import.meta.dirname, "..");
const TEST_DB = path.resolve(ROOT, "../core/.data/test.db");
const TODAY = "2026-10-22";

let client: Client;
const exportDir = mkdtempSync(path.join(tmpdir(), "mcp-exports-"));
const policyFile = path.join(mkdtempSync(path.join(tmpdir(), "mcp-policy-")), "policy.json");
writeFileSync(
  policyFile,
  JSON.stringify({ allowIdentityOverride: true, exportFormats: ["xlsx", "csv", "pdf", "html"] }),
);

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  const t = r.content[0]!.text;
  try {
    const parsed = JSON.parse(t);
    return typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  } catch {
    return t;
  }
};

beforeAll(async () => {
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--no-warnings", path.join(ROOT, "test", "fixture-server.mjs")],
      cwd: tmpdir(), // must work from any directory
      env: {
        ...(process.env as Record<string, string>),
        ASKSAFE_DB: "sqlite",
        SQLITE_PATH: TEST_DB,
        LLM_PROVIDER: "openai",
        LLM_MODEL: "unused-in-tests",
        AGENT_TODAY: TODAY,
        AGENT_DATA_DIR: mkdtempSync(path.join(tmpdir(), "mcp-data-")),
        AGENT_EXPORT_DIR: exportDir,
        POLICY_FILE: policyFile,
        AGENT_USER: "BOB",
      },
      stderr: "ignore",
    }),
  );
}, 60_000);
afterAll(async () => client?.close());

describe("MCP server", () => {
  it("lists the agent tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "ask_data_agent",
        "cancel_query",
        "describe_table",
        "export_report",
        "get_business_context",
        "get_query_status",
        "get_relationships",
        "list_conversations",
        "list_tables",
        "run_query",
        "search_business_terms",
        "validate_sql",
      ].sort(),
    );
  });

  it("gives business context with exact dates", async () => {
    const ctx = await call("get_business_context");
    expect(ctx.today).toBe(TODAY);
    expect(ctx.periods.find((p: { name: string }) => p.name === "last month")).toMatchObject({
      start: "2026-09-01",
    });
  });

  it("runs guarded queries and blocks unsafe ones", async () => {
    const terms = await call("search_business_terms", { query: "revenue" });
    expect(terms.hits[0].name).toBe("revenue");
    const ok = await call("run_query", { sql: "SELECT REGION_NAME FROM REGIONS ORDER BY 1" });
    expect(ok.status).toBe("SUCCEEDED");
    expect(ok.rowCount).toBe(5);
    const bad = await call("run_query", { sql: "SELECT CONTACT_EMAIL FROM CUSTOMERS" });
    expect(bad.ok).toBe(false);
    const del = await call("run_query", { sql: "DELETE FROM CUSTOMERS" });
    expect(del.ok).toBe(false);
  });

  it("exports a report file", async () => {
    const r = await call("export_report", {
      sql: "SELECT REGION_NAME, COUNT(*) AS CUSTOMERS FROM CUSTOMERS c JOIN REGIONS r ON r.REGION_ID = c.REGION_ID GROUP BY 1",
      title: "Customers by region",
      format: "csv",
    });
    expect(r.ok).toBe(true);
    expect(r.file).toBe(path.join(exportDir, "Customers-by-region.csv"));
  });
});
