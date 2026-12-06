/**
 * PostgreSQL adapter: catalogue, read-only execution, limits, timeouts, cancellation,
 * row security on Postgres and golden-question parity with SQLite.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  checkSql,
  compareResults,
  DataAgent,
  DataSourceError,
  fillTemplate,
  MemoryAuditLog,
  MemoryConversationStore,
  periodVariables,
  ScriptedProvider,
  SecurityPolicy,
  SemanticModel,
  SqliteDataSource,
  validateModelAgainstDatabase,
  type CompareMode,
  type Script,
} from "@asksafe/core";
import { PostgresDataSource } from "../src/index.js";
import { SQLITE_DB } from "./global-setup.js";

const ADMIN = process.env.PG_TEST_URL;
const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales");
const MODEL = path.join(FIXTURE, "sales.yaml");
const TODAY = "2026-10-22";

const readerUrl = () => {
  const u = new URL(ADMIN!);
  u.username = "asksafe_reader";
  u.password = "reader";
  return u.toString();
};

describe.skipIf(!ADMIN)("PostgresDataSource", () => {
  let ds: PostgresDataSource;
  beforeAll(async () => {
    ds = await PostgresDataSource.connect({ url: readerUrl(), schema: "asksafe_test" });
  });
  afterAll(() => ds?.close());

  it("reads the catalogue with upper-case names", async () => {
    expect(ds.dialect).toBe("postgres");
    expect(ds.baseQualifier).toBe("asksafe_test");
    const tables = await ds.listTables();
    expect(tables).toEqual(expect.arrayContaining(["SALES_ORDERS", "CUSTOMERS", "REGIONS"]));
    const t = await ds.describeTable("sales_orders");
    expect(t?.name).toBe("SALES_ORDERS");
    expect(t?.columns.find((c) => c.name === "ORDER_ID")?.isPrimaryKey).toBe(true);
    expect(t?.columns.find((c) => c.name === "ORDER_DATE")?.dbType).toBe("DATE");
    expect(t?.foreignKeys).toEqual(
      expect.arrayContaining([
        {
          fromTable: "SALES_ORDERS",
          fromColumn: "CUSTOMER_ID",
          toTable: "CUSTOMERS",
          toColumn: "CUSTOMER_ID",
        },
      ]),
    );
    expect(await ds.describeTable("NO_SUCH_TABLE")).toBeUndefined();
    expect((await ds.sampleValues("REGIONS", "REGION_NAME", 3)).length).toBe(3);
    await expect(ds.sampleValues("REGIONS; DROP", "X", 3)).rejects.toThrow(/Invalid identifier/);
  });

  it("returns JSON-friendly rows, upper-case columns and detects truncation", async () => {
    const r = await ds.execute(
      "SELECT ORDER_ID, ORDER_DATE, (SELECT SUM(UNIT_PRICE) FROM ORDER_LINES) AS TOTAL FROM SALES_ORDERS ORDER BY ORDER_ID",
      { maxRows: 5, timeoutMs: 10_000 },
    );
    expect(r.columns).toEqual(["ORDER_ID", "ORDER_DATE", "TOTAL"]);
    expect(r.rowCount).toBe(5);
    expect(r.truncated).toBe(true);
    expect(typeof r.rows[0]!.ORDER_ID).toBe("number");
    expect(typeof r.rows[0]!.TOTAL).toBe("number");
    expect(r.rows[0]!.ORDER_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("is read-only even if a write slipped past the guard", async () => {
    await expect(
      ds.execute("CREATE TABLE HACK (A INT)", { maxRows: 1, timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(DataSourceError);
    await expect(
      ds.execute("WITH X AS (DELETE FROM REGIONS RETURNING *) SELECT * FROM X", {
        maxRows: 1,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/read-only|permission denied/i);
    const n = await ds.execute("SELECT COUNT(*) AS N FROM REGIONS", { maxRows: 1, timeoutMs: 5000 });
    expect(n.rows[0]!.N).toBeGreaterThan(0);
  });

  it("stops slow queries and honours cancellation", async () => {
    await expect(ds.execute("SELECT pg_sleep(5)", { maxRows: 1, timeoutMs: 300 })).rejects.toMatchObject({
      code: "QUERY_TIMEOUT",
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    await expect(
      ds.execute("SELECT pg_sleep(5)", { maxRows: 1, timeoutMs: 30_000, signal: ac.signal }),
    ).rejects.toMatchObject({ code: "QUERY_CANCELLED" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("compiles SQL and classifies errors", async () => {
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    const bad = await ds.compile("SELECT NOPE FROM REGIONS");
    expect(bad.ok).toBe(false);
    await expect(
      ds.execute("SELECT NOPE FROM REGIONS", { maxRows: 1, timeoutMs: 5000 }),
    ).rejects.toMatchObject({
      code: "SQL_INVALID",
    });
  });

  it("runs trusted lookups with named parameters", async () => {
    const rows = await ds.lookup(
      "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id AND 1 = '1'::int ORDER BY 1",
      { user_id: "CAROL" },
    );
    expect(rows.map((r) => r.REGION_KEY)).toEqual(["2", "3"]);
    await expect(ds.lookup("SELECT :missing", {})).rejects.toThrow(/Missing parameter/);
  });

  it("matches the vocabulary", async () => {
    const model = SemanticModel.load(MODEL, "postgres", TODAY);
    expect(await validateModelAgainstDatabase(model, ds)).toEqual([]);
  });
});

describe.skipIf(!ADMIN)("golden questions on PostgreSQL", () => {
  interface Case {
    id: string;
    compare?: CompareMode;
    key_columns?: string[];
    sql?: string | Record<string, string>;
  }
  const golden = parse(readFileSync(path.join(FIXTURE, "golden.yaml"), "utf8")) as { cases: Case[] };
  const cases = golden.cases.filter((c) => c.sql);
  const vars = periodVariables(TODAY);
  const policyFor = (dialect: "sqlite" | "postgres") => {
    const model = SemanticModel.load(MODEL, dialect, TODAY);
    return { dialect, allowedTables: new Set(model.tables), sensitiveColumns: model.sensitiveColumns() };
  };
  let pgDs: PostgresDataSource;
  let liteDs: SqliteDataSource;
  beforeAll(async () => {
    pgDs = await PostgresDataSource.connect({ url: readerUrl(), schema: "asksafe_test" });
    liteDs = new SqliteDataSource(SQLITE_DB);
  });
  afterAll(async () => {
    await pgDs?.close();
    await liteDs?.close();
  });

  it("has reference SQL for both dialects", () => {
    expect(cases.length).toBeGreaterThan(40);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s gives the same answer as SQLite", async (_id, c) => {
    const pick = (d: "sqlite" | "postgres") => (typeof c.sql === "string" ? c.sql : c.sql![d]!);
    const pgSql = checkSql(fillTemplate(pick("postgres"), vars), policyFor("postgres"));
    const liteSql = checkSql(fillTemplate(pick("sqlite"), vars), policyFor("sqlite"));
    expect(pgSql.issues).toEqual([]);
    const opts = { maxRows: 5000, timeoutMs: 30_000 };
    const [p, l] = await Promise.all([pgDs.execute(pgSql.sql, opts), liteDs.execute(liteSql.sql, opts)]);
    const score = compareResults(p, l, c.compare ?? "set", c.key_columns);
    expect(score.reason).toBe(score.pass ? score.reason : "match");
    expect(score.pass).toBe(true);
  });
});

describe.skipIf(!ADMIN)("agent on PostgreSQL with row security", () => {
  const pack = {
    id: "sales",
    productName: "Sales",
    tagline: "t",
    rootDir: FIXTURE,
    semanticModelPath: MODEL,
    role: "r",
    domainNotes: "",
    starters: [],
    security: {
      keyLabel: "region",
      entitlementsSql: "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id",
      tables: {
        CUSTOMERS: { filter: "REGION_ID IN ({{keys}})", mask: {} },
        SALES_ORDERS: {
          filter: "CUSTOMER_ID IN (SELECT CUSTOMER_ID FROM {{base:CUSTOMERS}} WHERE REGION_ID IN ({{keys}}))",
          mask: { ORDER_NUMBER: "last4" as const },
        },
      },
    },
  };
  const ask = async (user: string, sql: string) => {
    const script: Script = async ({ call }) => {
      const r = await call("run_query", { sql });
      await call("submit_answer", { status: "answered", summary: "Done.", jobId: r.jobId });
    };
    const agent = await DataAgent.create({
      pack,
      provider: new ScriptedProvider(script),
      audit: new MemoryAuditLog(),
      store: new MemoryConversationStore(),
      fromEnv: false,
      config: {
        database: { kind: "postgres", url: readerUrl(), schema: "asksafe_test" },
        dialect: "postgres",
        semanticModelPath: MODEL,
        today: TODAY,
        policy: SecurityPolicy.parse({}),
      },
      dataSource: await PostgresDataSource.connect({ url: readerUrl(), schema: "asksafe_test" }),
    });
    try {
      return await agent.ask({ question: "q", userId: user });
    } finally {
      await agent.close();
    }
  };

  it("filters rows by entitlement and masks columns", async () => {
    const all = await ask("BOB", "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS");
    const alice = await ask("ALICE", "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS");
    const carol = await ask("CAROL", "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS");
    expect(all.status).toBe("answered");
    expect(Number(all.rows[0]!.N)).toBeGreaterThan(2);
    expect(Number(alice.rows[0]!.N)).toBe(1);
    expect(Number(carol.rows[0]!.N)).toBe(2);
    const masked = await ask("ALICE", "SELECT ORDER_NUMBER FROM SALES_ORDERS ORDER BY ORDER_ID LIMIT 3");
    for (const r of masked.rows) expect(String(r.ORDER_NUMBER)).toMatch(/^\*\*\*\*.{4}$/);
    const nobody = await ask("MALLORY", "SELECT COUNT(*) AS N FROM CUSTOMERS");
    expect(nobody.status).not.toBe("answered");
  });
});
