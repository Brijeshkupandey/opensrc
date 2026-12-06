/**
 * MySQL adapter: catalogue, read-only execution, limits, timeouts, cancellation,
 * row security on MySQL and golden-question parity with SQLite.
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
import { MysqlDataSource } from "../src/index.js";
import { SQLITE_DB } from "./global-setup.js";

const ADMIN = process.env.MYSQL_TEST_URL;
const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales");
const MODEL = path.join(FIXTURE, "sales.yaml");
const TODAY = "2026-10-22";

const readerUrl = () => {
  const u = new URL(ADMIN!);
  u.username = "asksafe_reader";
  u.password = "reader";
  u.pathname = "/asksafe_test";
  return u.toString();
};

describe.skipIf(!ADMIN)("MysqlDataSource", () => {
  let ds: MysqlDataSource;
  beforeAll(async () => {
    ds = await MysqlDataSource.connect({ url: readerUrl() });
  });
  afterAll(() => ds?.close());

  it("reads the catalogue", async () => {
    expect(ds.dialect).toBe("mysql");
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
    await expect(ds.execute("DELETE FROM REGIONS", { maxRows: 1, timeoutMs: 5000 })).rejects.toThrow(
      /read-only|READ ONLY|denied/i,
    );
    const n = await ds.execute("SELECT COUNT(*) AS N FROM REGIONS", { maxRows: 1, timeoutMs: 5000 });
    expect(n.rows[0]!.N).toBeGreaterThan(0);
  });

  it("stops slow queries and honours cancellation", async () => {
    await expect(ds.execute("SELECT SLEEP(5) AS S", { maxRows: 1, timeoutMs: 300 })).rejects.toMatchObject({
      code: "QUERY_TIMEOUT",
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    await expect(
      ds.execute("SELECT SLEEP(5) AS S", { maxRows: 1, timeoutMs: 30_000, signal: ac.signal }),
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
      "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id ORDER BY 1",
      { user_id: "CAROL" },
    );
    expect(rows.map((r) => r.REGION_KEY)).toEqual(["2", "3"]);
    await expect(ds.lookup("SELECT :missing", {})).rejects.toThrow(/Missing parameter/);
  });

  it("matches the vocabulary", async () => {
    const model = SemanticModel.load(MODEL, "mysql", TODAY);
    expect(await validateModelAgainstDatabase(model, ds)).toEqual([]);
  });
});

describe.skipIf(!ADMIN)("golden questions on MySQL", () => {
  interface Case {
    id: string;
    compare?: CompareMode;
    key_columns?: string[];
    sql?: string | Record<string, string | undefined>;
  }
  const golden = parse(readFileSync(path.join(FIXTURE, "golden.yaml"), "utf8")) as { cases: Case[] };
  const cases = golden.cases.filter((c) => c.sql);
  const vars = periodVariables(TODAY);
  const policyFor = (dialect: "sqlite" | "mysql") => {
    const model = SemanticModel.load(MODEL, dialect, TODAY);
    return {
      dialect,
      allowedTables: new Set(model.tables),
      tableNames: model.tableNames(),
      sensitiveColumns: model.sensitiveColumns(),
    };
  };
  let myDs: MysqlDataSource;
  let liteDs: SqliteDataSource;
  beforeAll(async () => {
    myDs = await MysqlDataSource.connect({ url: readerUrl() });
    liteDs = new SqliteDataSource(SQLITE_DB);
  });
  afterAll(async () => {
    await myDs?.close();
    await liteDs?.close();
  });

  it("has reference SQL for both dialects", () => {
    expect(cases.length).toBeGreaterThan(40);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s gives the same answer as SQLite", async (_id, c) => {
    const pick = (d: "sqlite" | "mysql") => (typeof c.sql === "string" ? c.sql : c.sql![d]!);
    const mySql = checkSql(fillTemplate(pick("mysql"), vars), policyFor("mysql"));
    const liteSql = checkSql(fillTemplate(pick("sqlite"), vars), policyFor("sqlite"));
    expect(mySql.issues).toEqual([]);
    const opts = { maxRows: 5000, timeoutMs: 30_000 };
    const [p, l] = await Promise.all([myDs.execute(mySql.sql, opts), liteDs.execute(liteSql.sql, opts)]);
    const score = compareResults(p, l, c.compare ?? "set", c.key_columns);
    expect(score.reason).toBe(score.pass ? score.reason : "match");
    expect(score.pass).toBe(true);
  });
});

describe.skipIf(!ADMIN)("agent on MySQL with row security", () => {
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
        database: { kind: "mysql", url: readerUrl() },
        dialect: "mysql",
        semanticModelPath: MODEL,
        today: TODAY,
        policy: SecurityPolicy.parse({}),
      },
      dataSource: await MysqlDataSource.connect({ url: readerUrl() }),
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
    // A lower-case spelling would not match the security CTE on a case-sensitive server: the guard refuses it.
    const lower = await ask("ALICE", "SELECT COUNT(DISTINCT REGION_ID) AS N FROM customers");
    expect(lower.status).not.toBe("answered");
  });
});
