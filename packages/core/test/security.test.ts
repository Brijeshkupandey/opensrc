/**
 * Security features: row-level security, masking, identity, conversation ownership, privacy modes,
 * policy, tamper-evident audit log, history retention.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DataAgent } from "../src/agent.js";
import { MemoryAuditLog, FileAuditLog, verifyAuditFile, verifyAuditFolder } from "../src/audit/audit-log.js";
import { MemoryConversationStore } from "../src/memory/conversation-store.js";
import { ScriptedProvider, type Script } from "../src/llm/scripted.js";
import { RowSecurity, quoteKeys } from "../src/security/row-security.js";
import { columnStats, resultForModel } from "../src/security/privacy.js";
import {
  assertProviderAllowed,
  defaultPolicy,
  loadPolicy,
  SecurityPolicy,
  stricterPrivacy,
} from "../src/policy.js";
import { checkSql } from "../src/guardrails/sql-guard.js";
import { salesPack } from "./fixtures/sales/pack.js";
import { MODEL_PATH, TEST_DB, TODAY, testDataSource, testModel, testPolicy } from "./helpers.js";

let agent: DataAgent | undefined;
afterEach(async () => {
  await agent?.close();
  agent = undefined;
});

async function make(
  script: Script,
  policy: Partial<SecurityPolicy> = {},
  privacyMode?: "full" | "summary" | "metadata",
) {
  const audit = new MemoryAuditLog();
  const store = new MemoryConversationStore();
  agent = await DataAgent.create({
    pack: salesPack,
    provider: new ScriptedProvider(script),
    audit,
    store,
    fromEnv: false,
    config: {
      dialect: "sqlite",
      database: { kind: "sqlite", path: TEST_DB },
      today: TODAY,
      policy: SecurityPolicy.parse(policy),
      privacyMode: privacyMode ?? "full",
    },
  });
  return { agent, audit, store };
}

/** Script: run one query and answer with it; records the tool result for inspection. */
function runAndAnswer(sql: string, seen: Record<string, unknown>[] = []): Script {
  return async ({ call }) => {
    const r = await call("run_query", { sql });
    seen.push(r);
    if (r.ok === false) {
      await call("submit_answer", {
        status: "refused",
        summary: `Not possible: ${JSON.stringify(r.issues)}`,
      });
      return;
    }
    await call("submit_answer", { status: "answered", summary: "Done.", jobId: r.jobId });
  };
}

const regionCount = (sql: string) => `SELECT COUNT(DISTINCT REGION_ID) AS N FROM (${sql}) x`;

describe("row-level security", () => {
  it("wraps restricted tables with filtered, masked CTEs of the same name", () => {
    const rs = new RowSecurity(salesPack.security!, testModel(), "sqlite", "main");
    const out = rs.apply("SELECT ORDER_NUMBER FROM SALES_ORDERS", ["SALES_ORDERS"], {
      userId: "ALICE",
      all: false,
      keys: ["1"],
    });
    expect(out).toMatch(/^WITH SALES_ORDERS AS \(SELECT /);
    expect(out).toContain(
      "FROM main.SALES_ORDERS WHERE CUSTOMER_ID IN (SELECT CUSTOMER_ID FROM main.CUSTOMERS WHERE REGION_ID IN ('1'))",
    );
    expect(out).toContain("'****' || substr(CAST(ORDER_NUMBER AS TEXT), -4) END AS ORDER_NUMBER");
    // Merges with the model's own WITH clause
    const merged = rs.apply(
      "WITH t AS (SELECT CUSTOMER_ID FROM CUSTOMERS) SELECT COUNT(*) FROM t",
      ["CUSTOMERS"],
      {
        userId: "ALICE",
        all: false,
        keys: ["1"],
      },
    );
    expect(merged).toMatch(/^WITH CUSTOMERS AS \(.*\),\nt AS \(/s);
    // Sensitive columns are not even part of the secured view
    expect(rs.cteFor("CUSTOMERS", { userId: "BOB", all: true, keys: [] })).not.toContain("CONTACT_EMAIL");
  });

  it("rejects unsafe entitlement keys", () => {
    expect(() => quoteKeys(["1') OR 1=1 --"])).toThrow(/Invalid entitlement key/);
    expect(quoteKeys(["E01", "O'K"].slice(0, 1))).toBe("'E01'");
  });

  it("limits each user to their entitled rows", async () => {
    const sql = "SELECT REGION_ID FROM CUSTOMERS";
    const seenAlice: Record<string, unknown>[] = [];
    let { agent: a } = await make(runAndAnswer(regionCount(sql), seenAlice));
    const alice = await a.ask({ question: "regions?", userId: "alice" });
    expect(alice.status).toBe("answered");
    expect(alice.rows[0]).toEqual({ N: 1 });
    await a.close();

    ({ agent: a } = await make(runAndAnswer(regionCount(sql))));
    agent = a;
    const carol = await a.ask({ question: "regions?", userId: "carol" });
    expect(carol.rows[0]).toEqual({ N: 2 });
    const bob = await a.ask({ question: "regions?", userId: "BOB" });
    expect((bob.rows[0] as { N: number }).N).toBeGreaterThan(2);
    // The SQL shown to the user is the model's SQL, not the security wrapper
    expect(bob.sql).toBe(regionCount(sql));
  });

  it("filters related tables through sub-selects (orders of entitled customers only)", async () => {
    const sql = `SELECT COUNT(DISTINCT c.REGION_ID) AS N FROM SALES_ORDERS o
      JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID`;
    const { agent: a } = await make(runAndAnswer(sql));
    const res = await a.ask({ question: "q", userId: "ALICE" });
    expect(res.rows[0]).toEqual({ N: 1 });
  });

  it("masks identifiers", async () => {
    const { agent: a } = await make(
      runAndAnswer("SELECT ORDER_NUMBER FROM SALES_ORDERS ORDER BY ORDER_ID LIMIT 3"),
    );
    const res = await a.ask({ question: "q", userId: "BOB" });
    expect(res.rows.length).toBe(3);
    for (const r of res.rows) expect(String(r.ORDER_NUMBER)).toMatch(/^\*\*\*\*.{4}$/);
  });

  it("blocks attempts to reach the physical tables", async () => {
    const policy = testPolicy();
    for (const sql of [
      "SELECT * FROM main.CUSTOMERS",
      'SELECT CUSTOMER_NAME FROM "main"."CUSTOMERS"',
      "SELECT CUSTOMER_NAME FROM temp.CUSTOMERS",
      "WITH CUSTOMERS AS (SELECT * FROM main.CUSTOMERS) SELECT COUNT(*) FROM CUSTOMERS",
      "SELECT COUNT(*) FROM REGIONS r JOIN main.CUSTOMERS c ON c.REGION_ID = r.REGION_ID",
      "SELECT USER_ID FROM USER_REGION_ACCESS",
    ]) {
      const g = checkSql(sql, policy);
      expect(g.ok, sql).toBe(false);
    }
  });

  it("denies users without entitlements and audits it", async () => {
    let called = false;
    const { agent: a, audit } = await make(async () => {
      called = true;
    });
    const res = await a.ask({ question: "Sales last month?", userId: "dave" });
    expect(res.status).toBe("error");
    expect(res.error?.code).toBe("ACCESS_DENIED");
    expect(called).toBe(false); // the AI model is never called
    expect(audit.events.map((e) => e.event)).toEqual(["access_denied"]);
    const anon = await a.ask({ question: "Sales last month?" });
    expect(anon.error?.code).toBe("ACCESS_DENIED");
  });

  it("re-runs (exports) apply the same rules", async () => {
    const { agent: a } = await make(async () => undefined);
    const r = await a.rerun(regionCount("SELECT REGION_ID FROM CUSTOMERS"), { userId: "ALICE" });
    expect(r.rows[0]).toEqual({ N: 1 });
    await expect(a.rerun("SELECT COUNT(*) FROM CUSTOMERS", { userId: "nobody" })).rejects.toThrow(
      /not entitled/,
    );
    await expect(a.rerun("SELECT * FROM main.CUSTOMERS", { userId: "BOB" })).rejects.toThrow(
      /Schema-qualified/,
    );
  });

  it("can be switched off by policy for single-user demos", async () => {
    const { agent: a } = await make(runAndAnswer(regionCount("SELECT REGION_ID FROM CUSTOMERS")), {
      enforceEntitlements: false,
    });
    const res = await a.ask({ question: "q", userId: "anyone" });
    expect((res.rows[0] as { N: number }).N).toBeGreaterThan(2);
  });

  it("example values in describe_table respect entitlements", async () => {
    let desc: Record<string, unknown> = {};
    const { agent: a } = await make(async ({ call }) => {
      desc = await call("describe_table", { table: "CUSTOMERS" });
      await call("submit_answer", { status: "clarification_needed", summary: "Which?" });
    });
    await a.ask({ question: "q", userId: "ALICE" });
    const region = (desc.columns as { name: string; exampleValues?: unknown[] }[]).find(
      (c) => c.name === "REGION_ID",
    );
    if (region?.exampleValues) expect(region.exampleValues).toEqual([1]);
  });
});

describe("conversation ownership", () => {
  it("users cannot open, rename or delete each other's conversations", async () => {
    const { agent: a } = await make(runAndAnswer("SELECT COUNT(*) AS N FROM REGIONS"));
    const bob = await a.ask({ question: "How many regions?", userId: "BOB" });
    expect(await a.getConversation(bob.sessionId, "ALICE")).toBeUndefined();
    expect(await a.getConversation(bob.sessionId, "bob")).toBeDefined();
    expect(await a.renameConversation(bob.sessionId, "x", "ALICE")).toBe(false);
    expect(await a.deleteConversation(bob.sessionId, "ALICE")).toBe(false);
    expect(await a.listConversations({ userId: "ALICE" })).toEqual([]);
    expect(await a.listConversations()).toEqual([]); // no user → nothing
    const follow = await a.ask({ question: "And now?", sessionId: bob.sessionId, userId: "ALICE" });
    expect(follow.error?.code).toBe("ACCESS_DENIED");
  });
});

describe("privacy modes", () => {
  const result = {
    columns: ["NAME", "AMOUNT", "DAY"],
    rows: [
      { NAME: "Acme", AMOUNT: 10, DAY: "2026-10-01" },
      { NAME: "Beta", AMOUNT: 30, DAY: "2026-10-03" },
    ],
    rowCount: 2,
    truncated: false,
    elapsedMs: 1,
  };

  it("summary mode sends statistics, never rows or names", () => {
    const v = resultForModel(result, "summary", 50);
    expect(v.rows).toBeUndefined();
    expect(JSON.stringify(v)).not.toContain("Acme");
    expect(columnStats(result)).toEqual([
      { column: "NAME", type: "text", nonNull: 2, distinct: 2 },
      { column: "AMOUNT", type: "number", nonNull: 2, total: 40, min: 10, max: 30, average: 20 },
      { column: "DAY", type: "text", nonNull: 2, distinct: 2, min: "2026-10-01", max: "2026-10-03" },
    ]);
  });

  it("metadata mode sends only columns and row count", () => {
    const v = resultForModel(result, "metadata", 50);
    expect(Object.keys(v).sort()).toEqual(["columns", "note", "rowCount", "truncated"]);
  });

  it("the policy minimum wins over a looser user choice, end to end", async () => {
    const seen: Record<string, unknown>[] = [];
    let system = "";
    let history = "";
    const { agent: a } = await make(
      async (ctx) => {
        system = ctx.system;
        history = JSON.stringify(ctx.history);
        await runAndAnswer("SELECT REGION_NAME, COUNT(*) AS N FROM REGIONS GROUP BY REGION_NAME", seen)(ctx);
      },
      { privacyMode: "summary" },
      "full",
    );
    expect(a.privacy).toBe("summary");
    const first = await a.ask({ question: "q", userId: "BOB" });
    expect(first.rows.length).toBeGreaterThan(1); // the user still sees everything
    expect(seen[0]!.rows).toBeUndefined();
    expect(seen[0]!.columnStats).toBeDefined();
    expect(system).toContain("Privacy mode: summary");
    await a.ask({ question: "again", sessionId: first.sessionId, userId: "BOB" });
    expect(history).not.toContain("[First rows]");
    expect(stricterPrivacy("metadata", "full")).toBe("metadata");
  });
});

describe("security policy", () => {
  it("has locked-down defaults and validates files (fail closed)", () => {
    const d = defaultPolicy();
    expect(d.enforceEntitlements).toBe(true);
    expect(d.allowIdentityOverride).toBe(false);
    expect(d.allowDevTools).toBe(false);
    const dir = mkdtempSync(path.join(tmpdir(), "policy-"));
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ privacyMode: "everything" }));
    expect(() => loadPolicy(bad)).toThrow(/invalid/);
    writeFileSync(bad, "{ not json");
    expect(() => loadPolicy(bad)).toThrow(/not valid JSON/);
    expect(loadPolicy(path.join(dir, "missing.json"))).toEqual(d);
  });

  it("restricts AI providers and endpoints", () => {
    const p = SecurityPolicy.parse({
      allowedProviders: ["openai"],
      allowedBaseUrls: ["https://ai.example.internal/"],
    });
    expect(() => assertProviderAllowed(p, "copilot")).toThrow(/not allowed/);
    expect(() => assertProviderAllowed(p, "anthropic", "https://ai.example.internal/")).toThrow(
      /not allowed/,
    );
    expect(() => assertProviderAllowed(p, "openai", "https://api.openai.com/v1")).toThrow(/allowed list/);
    expect(() => assertProviderAllowed(p, "openai", "https://ai.example.internal/v1")).not.toThrow();
    // Empty lists allow everything.
    const open = SecurityPolicy.parse({});
    expect(() => assertProviderAllowed(open, "anything", "https://x/")).not.toThrow();
  });

  it("checks the provider's default endpoint when none is configured", async () => {
    const policy = SecurityPolicy.parse({ allowedBaseUrls: ["https://ai.example.internal/"] });
    await expect(
      DataAgent.create({
        fromEnv: false,
        dataSource: testDataSource(),
        store: new MemoryConversationStore(),
        audit: new MemoryAuditLog(),
        config: {
          database: { kind: "sqlite", path: TEST_DB },
          semanticModelPath: MODEL_PATH,
          policy,
          llm: { provider: "openai", model: "m" },
        },
      }),
    ).rejects.toThrow(/allowed list/);
  });

  it("caps rows per answer", async () => {
    const { agent: a } = await make(runAndAnswer("SELECT ORDER_ID FROM SALES_ORDERS"), { maxRows: 25 });
    const res = await a.ask({ question: "q", userId: "BOB", options: { maxRows: 1000 } });
    expect(res.rowCount).toBe(25);
    expect(res.truncated).toBe(true);
  });
});

describe("tamper-evident audit log", () => {
  it("chains every entry and detects edits and deletions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "audit-"));
    const log = new FileAuditLog(dir);
    await Promise.all([
      log.write({ sessionId: "s", event: "question", question: "a" }),
      log.write({ sessionId: "s", event: "query", sql: "SELECT 1" }),
      log.write({ sessionId: "s", event: "export", format: "xlsx", rowCount: 3 }),
    ]);
    const [res] = verifyAuditFolder(dir);
    expect(res).toMatchObject({ ok: true, lines: 3 });

    const file = res!.file;
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, [lines[0], lines[1]!.replace("SELECT 1", "SELECT 2"), lines[2]].join("\n") + "\n");
    expect(verifyAuditFile(file)).toMatchObject({ ok: false, brokenAt: 2, reason: "content changed" });
    writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
    expect(verifyAuditFile(file)).toMatchObject({ ok: false, brokenAt: 2 });

    // A new logger continues an existing chain
    writeFileSync(file, lines.join("\n") + "\n");
    const log2 = new FileAuditLog(dir);
    await log2.write({ sessionId: "s", event: "answer" });
    expect(verifyAuditFile(file)).toMatchObject({ ok: true, lines: 4 });
  });
});

describe("history retention", () => {
  it("purges conversations older than the policy allows and can clear a user's history", async () => {
    const store = new MemoryConversationStore();
    const old = await store.create({ userId: "BOB" });
    (await store.get(old.id))!;
    // backdate
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (store as any).convs.get(old.id).updatedAt = "2020-01-01T00:00:00.000Z";
    await store.create({ userId: "BOB" });
    await store.create({ userId: "ALICE" });
    agent = await DataAgent.create({
      pack: salesPack,
      provider: new ScriptedProvider(async () => undefined),
      audit: new MemoryAuditLog(),
      store,
      dataSource: testDataSource(),
      fromEnv: false,
      config: {
        database: { kind: "sqlite", path: TEST_DB },
        today: TODAY,
        policy: SecurityPolicy.parse({ historyRetentionDays: 30 }),
      },
    });
    expect(await store.get(old.id)).toBeUndefined();
    expect(await agent.clearHistory("BOB")).toBe(1);
    expect((await store.list()).map((c) => c.userId)).toEqual(["ALICE"]);
  });
});
