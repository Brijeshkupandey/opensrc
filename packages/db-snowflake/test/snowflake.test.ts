/**
 * Snowflake adapter, offline: a fake pool and connection with the same shape as snowflake-sdk check the
 * session settings (time limit, date format), the rolled-back transaction around every query, row limits,
 * cancellation, timeouts, error classes, compile-only checks, lookups and the catalogue.
 */
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  parseSnowflakeUrl,
  SnowflakeDataSource,
  type SfConnection,
  type SfPool,
  type SfStatement,
} from "../src/index.js";

type Handler = (
  sql: string,
  opts: { binds?: unknown[]; describeOnly?: boolean },
) => { rows?: Record<string, unknown>[]; error?: Error & { sqlState?: string }; hang?: boolean };

function fakePool(handler: Handler) {
  const log: string[] = [];
  let cancels = 0;
  const conn: SfConnection = {
    execute(opts) {
      log.push(opts.describeOnly ? `DESCRIBE ${opts.sqlText}` : opts.sqlText);
      const r = handler(opts.sqlText, opts);
      const rows = r.rows ?? [];
      let finish: (() => void) | undefined;
      const stmt: SfStatement = {
        getColumns: () =>
          Object.keys(rows[0] ?? {}).map((n) => ({ getName: () => n, getType: () => "text" })),
        getNumRows: () => rows.length,
        cancel(cb) {
          cancels++;
          finish?.();
          cb?.();
        },
        streamRows: ({ start = 0, end = rows.length - 1 } = {}) => Readable.from(rows.slice(start, end + 1)),
      };
      const complete = () => opts.complete(r.error, stmt, opts.streamResult ? undefined : rows);
      if (r.hang)
        finish = () =>
          opts.complete(Object.assign(new Error("SQL execution canceled"), { sqlState: "57014" }), stmt);
      else setImmediate(complete);
      return stmt;
    },
  };
  const pool: SfPool = {
    use: (fn) => fn(conn),
    drain: async () => undefined,
    clear: async () => undefined,
  };
  return { pool, log, cancels: () => cancels };
}

const settings = parseSnowflakeUrl(
  "snowflake://READER:p%40ss@myorg-acct/sales_db/public?warehouse=WH&role=ASKSAFE_READ",
);
const opts = { maxRows: 2, timeoutMs: 5000 };
const rows3 = [{ n: 1 }, { n: 2 }, { n: 3 }];

describe("parseSnowflakeUrl", () => {
  it("reads account, user, database, schema, warehouse and role", () => {
    expect(settings).toMatchObject({
      account: "myorg-acct",
      username: "READER",
      password: "p@ss",
      database: "SALES_DB",
      schema: "PUBLIC",
      warehouse: "WH",
      role: "ASKSAFE_READ",
    });
    expect(parseSnowflakeUrl("snowflake://u@acct/db/s?privateKeyPath=/k.p8").privateKeyPath).toBe("/k.p8");
    expect(parseSnowflakeUrl("snowflake://u:p@acct/db/s", "other").schema).toBe("OTHER");
  });
  it("rejects bad URLs", () => {
    expect(() => parseSnowflakeUrl("mysql://x/y")).toThrow(/snowflake:\/\//);
    expect(() => parseSnowflakeUrl("snowflake://u:p@acct/db")).toThrow(/database and schema/);
    expect(() => parseSnowflakeUrl("snowflake://acct/db/s")).toThrow(/user/);
  });
});

describe("SnowflakeDataSource (fake driver)", () => {
  it("sets the time limit, runs inside a rolled-back transaction and caps rows", async () => {
    const f = fakePool((sql) => (sql.startsWith("SELECT") ? { rows: rows3 } : {}));
    const ds = new SnowflakeDataSource(f.pool, settings);
    const r = await ds.execute("SELECT n FROM SALES_ORDERS", opts);
    expect(r.columns).toEqual(["N"]);
    expect(r.rows).toEqual([{ N: 1 }, { N: 2 }]);
    expect(r.truncated).toBe(true);
    expect(f.log[0]).toMatch(
      /^ALTER SESSION SET DATE_OUTPUT_FORMAT = 'YYYY-MM-DD'.*STATEMENT_TIMEOUT_IN_SECONDS = 5$/,
    );
    expect(f.log.slice(1)).toEqual(["BEGIN", "SELECT n FROM SALES_ORDERS", "ROLLBACK"]);
    expect(ds.dialect).toBe("snowflake");
    expect(ds.baseQualifier).toBe("PUBLIC");
  });

  it("rolls back even when the query fails, and classifies errors", async () => {
    const f = fakePool((sql) =>
      sql.startsWith("SELECT")
        ? { error: Object.assign(new Error("invalid identifier 'NOPE'"), { sqlState: "42000" }) }
        : {},
    );
    const ds = new SnowflakeDataSource(f.pool, settings);
    await expect(ds.execute("SELECT NOPE FROM T", opts)).rejects.toMatchObject({ code: "SQL_INVALID" });
    expect(f.log.at(-1)).toBe("ROLLBACK");
    const t = fakePool((sql) =>
      sql.startsWith("SELECT")
        ? {
            error: Object.assign(
              new Error(
                "Statement reached its statement or warehouse timeout of 5 second(s) and was canceled.",
              ),
              { sqlState: "57014" },
            ),
          }
        : {},
    );
    await expect(new SnowflakeDataSource(t.pool, settings).execute("SELECT 1", opts)).rejects.toMatchObject({
      code: "QUERY_TIMEOUT",
    });
  });

  it("cancels the running statement on abort", async () => {
    const f = fakePool((sql) => (sql.startsWith("SELECT") ? { hang: true } : {}));
    const ds = new SnowflakeDataSource(f.pool, settings);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(ds.execute("SELECT SLOW()", { ...opts, signal: ac.signal })).rejects.toMatchObject({
      code: "QUERY_CANCELLED",
    });
    expect(f.cancels()).toBe(1);
    expect(f.log.at(-1)).toBe("ROLLBACK");
  });

  it("compiles without running, and binds lookup parameters", async () => {
    const f = fakePool((sql, o) =>
      o.describeOnly && sql.includes("NOPE")
        ? { error: Object.assign(new Error("invalid identifier"), { sqlState: "42000" }) }
        : { rows: [{ REGION_KEY: "2" }] },
    );
    const ds = new SnowflakeDataSource(f.pool, settings);
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    expect((await ds.compile("SELECT NOPE FROM REGIONS")).ok).toBe(false);
    expect(f.log).toContain("DESCRIBE SELECT REGION_NAME FROM REGIONS");
    expect(
      await ds.lookup("SELECT REGION_KEY FROM ACCESS WHERE USER_ID = :user_id", { user_id: "CAROL" }),
    ).toEqual([{ REGION_KEY: "2" }]);
    expect(f.log).toContain("SELECT REGION_KEY FROM ACCESS WHERE USER_ID = ?");
    await expect(ds.lookup("SELECT :missing", {})).rejects.toThrow(/Missing parameter/);
  });

  it("reads the catalogue", async () => {
    const f = fakePool((sql) => {
      if (sql.includes("INFORMATION_SCHEMA.TABLES")) return { rows: [{ TABLE_NAME: "SALES_ORDERS" }] };
      if (sql.includes("INFORMATION_SCHEMA.COLUMNS"))
        return {
          rows: [
            {
              COLUMN_NAME: "ORDER_ID",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "NO",
              NUMERIC_PRECISION: 38,
              NUMERIC_SCALE: 0,
            },
            {
              COLUMN_NAME: "CUSTOMER_ID",
              DATA_TYPE: "NUMBER",
              IS_NULLABLE: "YES",
              NUMERIC_PRECISION: 38,
              NUMERIC_SCALE: 0,
            },
          ],
        };
      if (sql.startsWith("SHOW PRIMARY KEYS")) return { rows: [{ column_name: "ORDER_ID" }] };
      if (sql.startsWith("SHOW IMPORTED KEYS"))
        return {
          rows: [
            { fk_column_name: "CUSTOMER_ID", pk_table_name: "CUSTOMERS", pk_column_name: "CUSTOMER_ID" },
          ],
        };
      return {};
    });
    const ds = new SnowflakeDataSource(f.pool, settings);
    expect(await ds.listTables()).toEqual(["SALES_ORDERS"]);
    const t = await ds.describeTable("sales_orders");
    expect(t?.columns[0]).toEqual({
      name: "ORDER_ID",
      dbType: "NUMBER(38,0)",
      nullable: false,
      isPrimaryKey: true,
    });
    expect(t?.foreignKeys).toEqual([
      { fromTable: "SALES_ORDERS", fromColumn: "CUSTOMER_ID", toTable: "CUSTOMERS", toColumn: "CUSTOMER_ID" },
    ]);
    expect(f.log).toContain('SHOW PRIMARY KEYS IN TABLE "SALES_DB"."PUBLIC"."SALES_ORDERS"');
  });
});
