import { afterEach, describe, expect, it } from "vitest";
import { AgentResponse } from "../src/contracts.js";
import { DataAgent } from "../src/agent.js";
import { MemoryAuditLog } from "../src/audit/audit-log.js";
import { MemoryConversationStore } from "../src/memory/conversation-store.js";
import { ScriptedProvider, type Script } from "../src/llm/scripted.js";
import type { ModelProvider } from "../src/llm/types.js";
import { MODEL_PATH, REVENUE, TEST_DB, TODAY } from "./helpers.js";

let agent: DataAgent | undefined;
afterEach(async () => {
  await agent?.close();
  agent = undefined;
});

async function make(script: Script | ModelProvider, extra: { maxToolCalls?: number } = {}) {
  const audit = new MemoryAuditLog();
  const store = new MemoryConversationStore();
  const provider = typeof script === "function" ? new ScriptedProvider(script) : script;
  agent = await DataAgent.create({
    provider,
    audit,
    store,
    config: {
      dialect: "sqlite",
      database: { kind: "sqlite", path: TEST_DB },
      semanticModelPath: MODEL_PATH,
      today: TODAY,
      limits: {
        maxRows: 1000,
        modelResultRows: 50,
        queryTimeoutMs: 10_000,
        maxToolCalls: extra.maxToolCalls ?? 20,
        maxSqlAttempts: 3,
      },
    },
  });
  return { agent, audit, store };
}

const TOP_CUSTOMERS_SQL = `SELECT c.CUSTOMER_NAME, ROUND(${REVENUE}, 2) AS TOTAL_REVENUE
  FROM SALES_ORDERS JOIN ORDER_LINES ON ORDER_LINES.ORDER_ID = SALES_ORDERS.ORDER_ID
  JOIN CUSTOMERS c ON c.CUSTOMER_ID = SALES_ORDERS.CUSTOMER_ID
  WHERE SALES_ORDERS.STATUS <> 'CANCELLED' AND SALES_ORDERS.ORDER_DATE BETWEEN '2026-01-01' AND '2026-10-22'
  GROUP BY c.CUSTOMER_NAME ORDER BY TOTAL_REVENUE DESC LIMIT 10`;

describe("DataAgent", () => {
  it("answers with data, columns, report and definitions — matching the shared contract", async () => {
    const { agent, audit } = await make(async ({ call }) => {
      const s = await call("search_business_terms", { query: "customers revenue" });
      expect((s.hits as { name: string }[]).some((h) => h.name === "revenue")).toBe(true);
      const r = await call("run_query", { sql: TOP_CUSTOMERS_SQL });
      expect(r.status).toBe("SUCCEEDED");
      await call("submit_answer", {
        status: "answered",
        summary: "Juniper Works leads.",
        jobId: r.jobId,
        definitionsUsed: ["revenue"],
        assumptions: ["This year = 2026-01-01 to 2026-10-22"],
        report: { title: "Top customers", chart: { type: "bar", x: "customer_name", y: ["TOTAL_REVENUE"] } },
      });
    });
    const res = await agent.ask({ question: "Top 10 customers by revenue this year", userId: "test" });
    expect(() => AgentResponse.parse(res)).not.toThrow();
    expect(res.status).toBe("answered");
    expect(res.rowCount).toBe(10);
    expect(res.columns.map((c) => [c.name, c.format])).toEqual([
      ["CUSTOMER_NAME", undefined],
      ["TOTAL_REVENUE", "currency"],
    ]);
    expect(res.reportDefinition?.chart).toMatchObject({
      type: "bar",
      x: "CUSTOMER_NAME",
      y: ["TOTAL_REVENUE"],
    });
    expect(res.reportDefinition?.exportFormats).toEqual(["xlsx", "csv", "pdf"]);
    expect(res.definitionsUsed[0]?.term).toBe("Revenue");
    expect(res.sql).toContain("SALES_ORDERS");
    expect(audit.events.map((e) => e.event)).toEqual(["question", "query", "answer"]);
  });

  it("blocks unsafe SQL, lets the model fix it, and audits the rejection", async () => {
    const { agent, audit } = await make(async ({ call }) => {
      const bad = await call("run_query", { sql: "SELECT * FROM CUSTOMERS" });
      expect(bad.ok).toBe(false);
      expect(bad.stage).toBe("guardrails");
      const good = await call("run_query", { sql: "SELECT CUSTOMER_NAME FROM CUSTOMERS ORDER BY 1 LIMIT 3" });
      await call("submit_answer", { status: "answered", summary: "Three customers.", jobId: good.jobId });
    });
    const res = await agent.ask({ question: "List three customers" });
    expect(res.status).toBe("answered");
    expect(res.toolTrace.map((t) => t.ok)).toEqual([false, true, true]);
    expect(audit.events.some((e) => e.event === "sql_rejected")).toBe(true);
  });

  it("limits failed SQL attempts", async () => {
    const { agent } = await make(async ({ call }) => {
      for (let i = 0; i < 3; i++) await call("run_query", { sql: "SELECT NOPE FROM REGIONS" });
      const fourth = await call("run_query", { sql: "SELECT REGION_NAME FROM REGIONS" });
      expect(String(fourth.error)).toMatch(/failed SQL attempts/);
      await call("submit_answer", { status: "clarification_needed", summary: "Could you rephrase?" });
    });
    const res = await agent.ask({ question: "something odd" });
    expect(res.status).toBe("clarification_needed");
  });

  it("rejects an 'answered' submission without a successful query, and unknown report columns", async () => {
    const { agent } = await make(async ({ call }) => {
      const noJob = await call("submit_answer", { status: "answered", summary: "Made up number." });
      expect(noJob.ok).toBe(false);
      const r = await call("run_query", {
        sql: "SELECT REGION_NAME, COUNT(*) AS N FROM CUSTOMERS c JOIN REGIONS USING (REGION_ID) GROUP BY 1",
      });
      const badCols = await call("submit_answer", {
        status: "answered",
        summary: "x",
        jobId: r.jobId,
        report: { title: "t", chart: { type: "bar", x: "NOPE", y: ["N"] } },
      });
      expect(badCols.ok).toBe(false);
      await call("submit_answer", { status: "answered", summary: "Customers per region.", jobId: r.jobId });
    });
    const res = await agent.ask({ question: "customers per region" });
    expect(res.status).toBe("answered");
    expect(res.reportDefinition?.chart).toMatchObject({ type: "bar", x: "REGION_NAME", y: ["N"] });
  });

  it("supports refusals", async () => {
    const { agent } = await make(async ({ call }) => {
      await call("submit_answer", { status: "refused", summary: "I can only read data, not delete it." });
    });
    const res = await agent.ask({ question: "Delete all cancelled orders" });
    expect(res.status).toBe("refused");
    expect(res.rows).toEqual([]);
    expect(res.reportDefinition).toBeUndefined();
  });

  it("keeps conversation history for follow-up questions", async () => {
    const seen: number[] = [];
    const { agent } = await make(async ({ call, history }) => {
      seen.push(history.length);
      const r = await call("run_query", { sql: "SELECT COUNT(*) AS N FROM REGIONS" });
      await call("submit_answer", { status: "answered", summary: "We have 5 regions.", jobId: r.jobId });
    });
    const first = await agent.ask({ question: "How many regions?" });
    const second = await agent.ask({ question: "And customers?", sessionId: first.sessionId });
    expect(second.sessionId).toBe(first.sessionId);
    expect(seen).toEqual([0, 2]);
  });

  it("falls back to the last successful query when the model answers in text", async () => {
    const { agent } = await make(async ({ call }) => {
      await call("run_query", { sql: "SELECT COUNT(*) AS N FROM REGIONS" });
      return "There are 5 regions.";
    });
    const res = await agent.ask({ question: "How many regions?" });
    expect(res.status).toBe("answered");
    expect(res.rows).toEqual([{ N: 5 }]);
  });

  it("keeps the data with a neutral summary when the model stops without answering", async () => {
    const { agent } = await make(async ({ call }) => {
      await call("run_query", { sql: "SELECT COUNT(*) AS N FROM REGIONS" });
    });
    const res = await agent.ask({ question: "How many regions?" });
    expect(res.status).toBe("answered");
    expect(res.summary).toBe("Here are the results for: How many regions.");
    expect(res.rows).toEqual([{ N: 5 }]);
    expect(res.assumptions[0]).toMatch(/generated automatically/);
  });

  it("enforces the tool budget", async () => {
    const { agent } = await make(
      async ({ call }) => {
        for (let i = 0; i < 5; i++) await call("list_tables", {});
      },
      { maxToolCalls: 3 },
    );
    const res = await agent.ask({ question: "loop" });
    expect(res.status).toBe("error");
    expect(res.toolTrace.filter((t) => !t.ok).length).toBe(2);
  });

  it("returns a MODEL_ERROR response (not an exception) when the provider fails", async () => {
    const failing: ModelProvider = {
      name: "failing",
      run: async () => {
        throw new Error("network down");
      },
      close: async () => {},
    };
    const { agent } = await make(failing);
    const res = await agent.ask({ question: "anything" });
    expect(res.status).toBe("error");
    expect(res.error?.code).toBe("MODEL_ERROR");
  });

  it("validates the request", async () => {
    const { agent } = await make(async () => undefined);
    const res = await agent.ask({ question: "   " });
    expect(res.error?.code).toBe("BAD_REQUEST");
  });

  it("describe_table hides sensitive columns and shows example values", async () => {
    const { agent } = await make(async ({ call }) => {
      const d = await call("describe_table", { table: "customers" });
      const cols = d.columns as { name: string; sensitive?: boolean; exampleValues?: unknown[] }[];
      expect(cols.find((c) => c.name === "CONTACT_EMAIL")?.sensitive).toBe(true);
      expect(cols.find((c) => c.name === "SEGMENT")?.exampleValues).toEqual([
        "Enterprise",
        "Mid-Market",
        "SMB",
      ]);
      const unknown = await call("describe_table", { table: "SECRET_TABLE" });
      expect(unknown.error).toBeDefined();
      await call("submit_answer", { status: "clarification_needed", summary: "ok" });
    });
    await agent.ask({ question: "describe" });
  });
});
