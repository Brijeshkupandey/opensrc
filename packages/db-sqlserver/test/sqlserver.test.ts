/**
 * SQL Server adapter (live): catalogue, rolled-back execution, limits, timeouts, cancellation,
 * row security on SQL Server and answers that match SQLite. Runs when MSSQL_TEST_URL is set (GitHub CI).
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { SqlServerDataSource } from "../src/index.js";
import { databaseUrl, READER_PASSWORD, SQLITE_DB } from "./global-setup.js";

const ADMIN = process.env.MSSQL_TEST_URL;
const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales");
const MODEL = path.join(FIXTURE, "sales.yaml");
const TODAY = "2026-10-22";
const SCHEMA = "asksafe_test";

const readerUrl = () => databaseUrl(ADMIN!, "asksafe", { name: "asksafe_reader", password: READER_PASSWORD });
const connect = () => SqlServerDataSource.connect({ url: readerUrl(), schema: SCHEMA });

describe.skipIf(!ADMIN)("SqlServerDataSource", () => {
  let ds: SqlServerDataSource;
  beforeAll(async () => {
    ds = await connect();
  });
  afterAll(() => ds?.close());

  it("reads the catalogue", async () => {
    expect(ds.dialect).toBe("sqlserver");
    expect(ds.baseQualifier).toBe(SCHEMA);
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

  it("refuses a login whose default schema is different", async () => {
    await expect(SqlServerDataSource.connect({ url: readerUrl(), schema: "dbo" })).rejects.toThrow(
      /DEFAULT_SCHEMA/,
    );
  });

  it("returns JSON-friendly rows and detects truncation", async () => {
    const r = await ds.execute(
      "SELECT ORDER_ID, ORDER_DATE, (SELECT SUM(UNIT_PRICE) FROM ORDER_LINES) AS TOTAL, COUNT_BIG(*) OVER () AS N FROM SALES_ORDERS ORDER BY ORDER_ID",
      { maxRows: 5, timeoutMs: 10_000 },
    );
    expect(r.columns).toEqual(["ORDER_ID", "ORDER_DATE", "TOTAL", "N"]);
    expect(r.rowCount).toBe(5);
    expect(r.truncated).toBe(true);
    expect(typeof r.rows[0]!.ORDER_ID).toBe("number");
    expect(typeof r.rows[0]!.TOTAL).toBe("number");
    expect(typeof r.rows[0]!.N).toBe("number");
    expect(r.rows[0]!.ORDER_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The connection is still usable after stopping early.
    const n = await ds.execute("SELECT COUNT(*) AS N FROM REGIONS", { maxRows: 1, timeoutMs: 5000 });
    expect(n.rows[0]!.N).toBeGreaterThan(0);
  });

  it("cannot write even if a write slipped past the guard", async () => {
    await expect(
      ds.execute("CREATE TABLE HACK (A INT)", { maxRows: 1, timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(DataSourceError);
    await expect(ds.execute("DELETE FROM REGIONS", { maxRows: 1, timeoutMs: 5000 })).rejects.toBeInstanceOf(
      DataSourceError,
    );
    const n = await ds.execute("SELECT COUNT(*) AS N FROM REGIONS", { maxRows: 1, timeoutMs: 5000 });
    expect(n.rows[0]!.N).toBeGreaterThan(0);
  });

  it("stops slow queries and honours cancellation", async () => {
    await expect(
      ds.execute("WAITFOR DELAY '00:00:05'; SELECT 1 AS X", { maxRows: 1, timeoutMs: 300 }),
    ).rejects.toMatchObject({ code: "QUERY_TIMEOUT" });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    await expect(
      ds.execute("WAITFOR DELAY '00:00:05'; SELECT 1 AS X", {
        maxRows: 1,
        timeoutMs: 30_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "QUERY_CANCELLED" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("compiles SQL and classifies errors", async () => {
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    expect((await ds.compile("SELECT NOPE FROM REGIONS")).ok).toBe(false);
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
    expect(rows.map((r) => String(r.REGION_KEY))).toEqual(["2", "3"]);
    await expect(ds.lookup("SELECT :missing", {})).rejects.toThrow(/Missing parameter/);
  });

  it("matches the vocabulary", async () => {
    const model = SemanticModel.load(MODEL, "sqlserver", TODAY);
    expect(await validateModelAgainstDatabase(model, ds)).toEqual([]);
  });
});

describe.skipIf(!ADMIN)("T-SQL answers match SQLite", () => {
  const vars = periodVariables(TODAY);
  const policyFor = (dialect: "sqlite" | "sqlserver") => {
    const model = SemanticModel.load(MODEL, dialect, TODAY);
    return {
      dialect,
      allowedTables: new Set(model.tables),
      tableNames: model.tableNames(),
      sensitiveColumns: model.sensitiveColumns(),
    };
  };
  const cases: { id: string; compare: CompareMode; sqlite: string; tsql: string }[] = [
    {
      id: "revenue last month",
      compare: "scalar",
      sqlite: `SELECT ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{last_month_start}}' AND '{{last_month_end}}'`,
      tsql: `SELECT ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{last_month_start}}' AND '{{last_month_end}}'`,
    },
    {
      id: "top 5 customers this year",
      compare: "ordered",
      sqlite: `SELECT c.CUSTOMER_NAME, ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{ytd_start}}' AND '{{today}}'
        GROUP BY c.CUSTOMER_ID, c.CUSTOMER_NAME ORDER BY REVENUE DESC LIMIT 5`,
      tsql: `SELECT TOP 5 c.CUSTOMER_NAME, ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{ytd_start}}' AND '{{today}}'
        GROUP BY c.CUSTOMER_ID, c.CUSTOMER_NAME ORDER BY REVENUE DESC`,
    },
    {
      id: "monthly revenue, last 12 months",
      compare: "ordered",
      sqlite: `SELECT strftime('%Y-%m', o.ORDER_DATE) AS MONTH, ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{last_12m_start}}' AND '{{last_12m_end}}'
        GROUP BY MONTH ORDER BY MONTH`,
      tsql: `SELECT CONVERT(char(7), o.ORDER_DATE, 120) AS MONTH, ROUND(SUM(l.QUANTITY * l.UNIT_PRICE * (1 - l.DISCOUNT_PCT)), 2) AS REVENUE
        FROM SALES_ORDERS o JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID
        WHERE o.STATUS <> 'CANCELLED' AND o.ORDER_DATE BETWEEN '{{last_12m_start}}' AND '{{last_12m_end}}'
        GROUP BY CONVERT(char(7), o.ORDER_DATE, 120) ORDER BY MONTH`,
    },
    {
      id: "average delay by region last month",
      compare: "set",
      sqlite: `SELECT r.REGION_NAME, ROUND(AVG(julianday(s.DELIVERED_DATE) - julianday(o.PROMISED_DELIVERY_DATE)), 2) AS AVG_DELAY_DAYS
        FROM SHIPMENTS s JOIN SALES_ORDERS o ON o.ORDER_ID = s.ORDER_ID
        JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID JOIN REGIONS r ON r.REGION_ID = c.REGION_ID
        WHERE s.DELIVERED_DATE > o.PROMISED_DELIVERY_DATE AND o.ORDER_DATE BETWEEN '{{last_month_start}}' AND '{{last_month_end}}'
        GROUP BY r.REGION_NAME`,
      tsql: `SELECT r.REGION_NAME, ROUND(AVG(CAST(DATEDIFF(day, o.PROMISED_DELIVERY_DATE, s.DELIVERED_DATE) AS FLOAT)), 2) AS AVG_DELAY_DAYS
        FROM SHIPMENTS s JOIN SALES_ORDERS o ON o.ORDER_ID = s.ORDER_ID
        JOIN CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID JOIN REGIONS r ON r.REGION_ID = c.REGION_ID
        WHERE s.DELIVERED_DATE > o.PROMISED_DELIVERY_DATE AND o.ORDER_DATE BETWEEN '{{last_month_start}}' AND '{{last_month_end}}'
        GROUP BY r.REGION_NAME`,
    },
    {
      id: "customers ordering every month of last quarter",
      compare: "scalar",
      sqlite: `SELECT COUNT(*) AS CUSTOMERS FROM (
          SELECT CUSTOMER_ID FROM SALES_ORDERS
          WHERE STATUS <> 'CANCELLED' AND ORDER_DATE BETWEEN '{{last_quarter_start}}' AND '{{last_quarter_end}}'
          GROUP BY CUSTOMER_ID HAVING COUNT(DISTINCT strftime('%Y-%m', ORDER_DATE)) = 3)`,
      tsql: `SELECT COUNT(*) AS CUSTOMERS FROM (
          SELECT CUSTOMER_ID FROM SALES_ORDERS
          WHERE STATUS <> 'CANCELLED' AND ORDER_DATE BETWEEN '{{last_quarter_start}}' AND '{{last_quarter_end}}'
          GROUP BY CUSTOMER_ID HAVING COUNT(DISTINCT CONVERT(char(7), ORDER_DATE, 120)) = 3) t`,
    },
  ];
  let msDs: SqlServerDataSource;
  let liteDs: SqliteDataSource;
  beforeAll(async () => {
    msDs = await connect();
    liteDs = new SqliteDataSource(SQLITE_DB);
  });
  afterAll(async () => {
    await msDs?.close();
    await liteDs?.close();
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s", async (_id, c) => {
    const ms = checkSql(fillTemplate(c.tsql, vars), policyFor("sqlserver"));
    const lite = checkSql(fillTemplate(c.sqlite, vars), policyFor("sqlite"));
    expect(ms.issues).toEqual([]);
    const opts = { maxRows: 5000, timeoutMs: 30_000 };
    const [m, l] = await Promise.all([msDs.execute(ms.sql, opts), liteDs.execute(lite.sql, opts)]);
    const score = compareResults(m, l, c.compare);
    expect(score.reason).toBe(score.pass ? score.reason : "match");
    expect(score.pass).toBe(true);
  });
});

describe.skipIf(!ADMIN)("agent on SQL Server with row security", () => {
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
        database: { kind: "sqlserver", url: readerUrl(), schema: SCHEMA },
        dialect: "sqlserver",
        semanticModelPath: MODEL,
        today: TODAY,
        policy: SecurityPolicy.parse({}),
      },
      dataSource: await connect(),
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
    const masked = await ask("ALICE", "SELECT TOP 3 ORDER_NUMBER FROM SALES_ORDERS ORDER BY ORDER_ID");
    expect(masked.status).toBe("answered");
    for (const r of masked.rows) expect(String(r.ORDER_NUMBER)).toMatch(/^\*\*\*\*.{4}$/);
    const nobody = await ask("MALLORY", "SELECT COUNT(*) AS N FROM CUSTOMERS");
    expect(nobody.status).not.toBe("answered");
    const lower = await ask("ALICE", "SELECT COUNT(DISTINCT REGION_ID) AS N FROM customers");
    expect(lower.status).not.toBe("answered");
  });
});
