/**
 * Redis adapter: read-only access (proved with an ACL user that may only read), catalogue from the mapping,
 * execution on the snapshot, refresh, key limits, Hash / JSON-string / RedisJSON values, drafting a mapping for
 * an unseen database, golden-question parity with SQLite and row security.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "redis";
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
import {
  convert,
  draftMapping,
  inferType,
  parseMapping,
  pick,
  RedisDataSource,
  RedisReader,
} from "../src/index.js";
import { MAPPING_FILE, readerUrl, SQLITE_DB } from "./global-setup.js";

const ADMIN = process.env.REDIS_TEST_URL;
const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales");
const MODEL = path.join(FIXTURE, "sales.yaml");
const TODAY = "2026-10-22";

describe("conversions (offline)", () => {
  it("converts Redis strings to column values", () => {
    expect(convert("42", "integer")).toBe(42);
    expect(convert("4.5", "integer")).toBeNull();
    expect(convert("4.50", "real")).toBe(4.5);
    expect(convert("abc", "real")).toBeNull();
    expect(convert("2026-10-01T08:00:00Z", "date")).toBe("2026-10-01");
    expect(convert("1790000000", "date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(convert("yes", "boolean")).toBe(1);
    expect(convert({ a: 1 }, "text")).toBe('{"a":1}');
    expect(convert("", "text")).toBeNull();
  });

  it("reads fields in any case and dotted paths", () => {
    expect(pick({ Name: "x" }, "NAME")).toBe("x");
    expect(pick({ address: { city: "Austin" } }, "address.city")).toBe("Austin");
    expect(pick({ a: 1 }, "b")).toBeUndefined();
  });

  it("infers column types from samples", () => {
    expect(inferType(["1", "2", ""])).toBe("integer");
    expect(inferType(["1.5", 2])).toBe("real");
    expect(inferType(["2026-01-02"])).toBe("date");
    expect(inferType(["true", "FALSE"])).toBe("boolean");
    expect(inferType(["a", "1"])).toBe("text");
  });

  it("validates the mapping", () => {
    expect(() => parseMapping({ tables: { T: { keys: "*", columns: { A: "text" } } } })).toThrow(/prefix/);
    expect(() =>
      parseMapping({ tables: { T: { keys: "t:*", primaryKey: ["B"], columns: { A: "text" } } } }),
    ).toThrow(/no column B/);
    expect(() =>
      parseMapping({ tables: { T: { keys: "t:*", columns: { A: "text" }, references: { A: "X.Y" } } } }),
    ).toThrow(/unknown X.Y/);
    const m = parseMapping({ tables: { T: { keys: "t:*", columns: { A: "text" } } } });
    expect(m.refreshSeconds).toBe(60);
    expect(m.maxKeysPerTable).toBe(100_000);
  });
});

describe.skipIf(!ADMIN)("RedisDataSource", () => {
  let ds: RedisDataSource;
  let admin: ReturnType<typeof createClient>;
  beforeAll(async () => {
    ds = await RedisDataSource.connect({ url: readerUrl(ADMIN!), mappingFile: MAPPING_FILE });
    admin = createClient({ url: ADMIN!, RESP: 2 });
    await admin.connect();
  });
  afterAll(async () => {
    await ds?.close();
    await admin?.close();
  });

  it("works with an account that may only read, and never sends other commands", async () => {
    const reader = await RedisReader.connect(readerUrl(ADMIN!));
    try {
      await expect(reader.send("SET", "x", "1")).rejects.toThrow(/not allowed/);
      await expect(reader.send("FLUSHALL")).rejects.toThrow(/not allowed/);
      await expect(reader.send("EVAL", "return 1", "0")).rejects.toThrow(/not allowed/);
    } finally {
      await reader.close();
    }
    // The account itself refuses writes too (defence in depth).
    const raw = createClient({ url: readerUrl(ADMIN!), RESP: 2 });
    await raw.connect();
    try {
      await expect(raw.sendCommand(["SET", "asksafe-test", "1"])).rejects.toThrow(/NOPERM/);
    } finally {
      await raw.close();
    }
    expect(ds.description).toMatch(/^Redis \(.+, 11 tables · snapshot/);
  });

  it("reads the catalogue from the mapping", async () => {
    expect(ds.dialect).toBe("sqlite");
    expect(await ds.listTables()).toEqual(expect.arrayContaining(["SALES_ORDERS", "CUSTOMERS", "REGIONS"]));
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
    const lite = new SqliteDataSource(SQLITE_DB);
    for (const table of await lite.listTables()) {
      const a = await lite.execute(`SELECT COUNT(*) AS N FROM ${table}`, { maxRows: 1, timeoutMs: 10_000 });
      const b = await ds.execute(`SELECT COUNT(*) AS N FROM ${table}`, { maxRows: 1, timeoutMs: 10_000 });
      expect([table, b.rows[0]!.N]).toEqual([table, a.rows[0]!.N]);
    }
    await lite.close();
  });

  it("returns typed rows, detects truncation and stops slow queries", async () => {
    const r = await ds.execute("SELECT ORDER_ID, ORDER_DATE FROM SALES_ORDERS ORDER BY ORDER_ID", {
      maxRows: 5,
      timeoutMs: 10_000,
    });
    expect(r.rowCount).toBe(5);
    expect(r.truncated).toBe(true);
    expect(typeof r.rows[0]!.ORDER_ID).toBe("number");
    expect(r.rows[0]!.ORDER_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await expect(
      ds.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n", {
        maxRows: 1,
        timeoutMs: 300,
      }),
    ).rejects.toMatchObject({ code: "QUERY_TIMEOUT" });
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    expect((await ds.compile("SELECT NOPE FROM REGIONS")).ok).toBe(false);
  });

  it("runs trusted lookups and matches the vocabulary", async () => {
    const rows = await ds.lookup(
      "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id ORDER BY 1",
      {
        user_id: "CAROL",
      },
    );
    expect(rows.map((r) => String(r.REGION_KEY))).toEqual(["2", "3"]);
    expect(await validateModelAgainstDatabase(SemanticModel.load(MODEL, "sqlite", TODAY), ds)).toEqual([]);
  });

  it("refreshes the snapshot when it is older than refreshSeconds", async () => {
    await admin.sendCommand(["HSET", "t_regions:900", "REGION_ID", "900", "REGION_NAME", "Test Region"]);
    try {
      const mapping = { ...ds.mapping, refreshSeconds: 2, tables: { REGIONS: ds.mapping.tables.REGIONS! } };
      const fresh = await RedisDataSource.connect({ url: readerUrl(ADMIN!), mapping });
      const count = async () =>
        (
          await fresh.execute("SELECT COUNT(*) AS N FROM REGIONS WHERE REGION_NAME = 'Test Region'", {
            maxRows: 1,
            timeoutMs: 5000,
          })
        ).rows[0]!.N;
      expect(await count()).toBe(1);
      await admin.sendCommand(["DEL", "t_regions:900"]);
      expect(await count()).toBe(1); // still within refreshSeconds: answered from the snapshot
      await new Promise((r) => setTimeout(r, 2100));
      expect(await count()).toBe(0); // older than refreshSeconds: read again
      await fresh.close();
    } finally {
      await admin.sendCommand(["DEL", "t_regions:900"]);
    }
  });

  it("refuses to answer from partial data above maxKeysPerTable", async () => {
    await expect(
      RedisDataSource.connect({ url: readerUrl(ADMIN!), mapping: { ...ds.mapping, maxKeysPerTable: 10 } }),
    ).rejects.toThrow(/more than 10 keys/);
  });

  it("reads JSON strings with nested fields and fills a column from the key", async () => {
    await admin.sendCommand([
      "SET",
      "demo:product:1",
      JSON.stringify({ name: "Desk", price: "199.5", info: { color: "oak" } }),
    ]);
    await admin.sendCommand([
      "SET",
      "demo:product:2",
      JSON.stringify({ name: "Lamp", price: 25, info: { color: "black" } }),
    ]);
    try {
      const mapping = parseMapping({
        tables: {
          PRODUCT: {
            keys: "demo:product:*",
            type: "string",
            keyColumn: "ID",
            primaryKey: ["ID"],
            columns: {
              ID: "integer",
              NAME: "text",
              PRICE: "real",
              COLOR: { type: "text", field: "info.color" },
            },
          },
        },
      });
      const j = await RedisDataSource.connect({ url: readerUrl(ADMIN!), mapping });
      const r = await j.execute("SELECT ID, NAME, PRICE, COLOR FROM PRODUCT ORDER BY ID", {
        maxRows: 10,
        timeoutMs: 5000,
      });
      expect(r.rows).toEqual([
        { ID: 1, NAME: "Desk", PRICE: 199.5, COLOR: "oak" },
        { ID: 2, NAME: "Lamp", PRICE: 25, COLOR: "black" },
      ]);
      await j.close();
    } finally {
      await admin.sendCommand(["DEL", "demo:product:1", "demo:product:2"]);
    }
  });

  it("reads RedisJSON documents (Redis 8 / Redis Stack)", async (ctx) => {
    try {
      await admin.sendCommand([
        "JSON.SET",
        "demo:doc:1",
        "$",
        JSON.stringify({ title: "A", stats: { views: 3 } }),
      ]);
    } catch {
      ctx.skip(); // this server has no JSON module
    }
    try {
      const mapping = parseMapping({
        tables: {
          DOC: {
            keys: "demo:doc:*",
            type: "json",
            keyColumn: "ID",
            columns: { ID: "integer", TITLE: "text", VIEWS: { type: "integer", field: "stats.views" } },
          },
        },
      });
      const j = await RedisDataSource.connect({ url: readerUrl(ADMIN!), mapping });
      const r = await j.execute("SELECT ID, TITLE, VIEWS FROM DOC", { maxRows: 10, timeoutMs: 5000 });
      expect(r.rows).toEqual([{ ID: 1, TITLE: "A", VIEWS: 3 }]);
      await j.close();
    } finally {
      await admin.sendCommand(["DEL", "demo:doc:1"]);
    }
  });

  it("drafts a mapping for a database it has never seen", async () => {
    const keys = [
      ["HSET", "shop:customer:1", "name", "Asha", "city", "Austin", "since", "2024-03-01"],
      ["HSET", "shop:customer:2", "name", "Ravi", "city", "Dallas", "since", "2025-01-15"],
      ["HSET", "shop:order:10", "order_id", "10", "customer_id", "1", "amount", "120.50", "paid", "true"],
      ["HSET", "shop:order:11", "order_id", "11", "customer_id", "2", "amount", "80", "paid", "false"],
      ["RPUSH", "shop:queue:jobs", "a", "b"],
      ["HSET", "shop:order:12", "order_id", "12", "customer_id", "2", "amount", "5", "paid", "false"],
      ["HSET", "shop:group:1", "group", "admins", "key", "k1"],
    ];
    for (const k of keys) await admin.sendCommand(k);
    try {
      const reader = await RedisReader.connect(readerUrl(ADMIN!));
      const { mapping, notes } = await draftMapping(reader);
      await reader.close();
      const customer = mapping.tables.SHOP_CUSTOMER!;
      const order = mapping.tables.SHOP_ORDER!;
      expect(customer.keys).toBe("shop:customer:*");
      expect(customer.keyColumn).toBe("ID");
      expect(customer.columns).toMatchObject({
        NAME: { type: "text", field: "name" },
        SINCE: { type: "date", field: "since" },
        ID: { type: "integer" },
      });
      expect(order.primaryKey).toEqual(["ORDER_ID"]);
      expect(order.columns).toMatchObject({ AMOUNT: { type: "real" }, PAID: { type: "boolean" } });
      expect(notes.join(" ")).toMatch(/shop:queue.*list/);
      // SQL words are not used as names: table GROUP → GROUPS, column key → KEY_FIELD.
      expect(mapping.tables.SHOP_GROUP?.columns).toMatchObject({
        GROUP_FIELD: { field: "group" },
        KEY_FIELD: { field: "key" },
      });
      const unseen = await RedisDataSource.connect({
        url: readerUrl(ADMIN!),
        mapping: { ...mapping, tables: { SHOP_CUSTOMER: customer, SHOP_ORDER: order } },
      });
      const r = await unseen.execute(
        "SELECT c.NAME, SUM(o.AMOUNT) AS TOTAL FROM SHOP_ORDER o JOIN SHOP_CUSTOMER c ON c.ID = o.CUSTOMER_ID WHERE o.PAID = 1 GROUP BY c.NAME",
        { maxRows: 10, timeoutMs: 5000 },
      );
      expect(r.rows).toEqual([{ NAME: "Asha", TOTAL: 120.5 }]);
      await unseen.close();
    } finally {
      await admin.sendCommand(["DEL", ...keys.map((k) => k[1]!)]);
    }
  });

  it("is a DataSourceError when Redis is unreachable", async () => {
    await expect(
      RedisDataSource.connect({ url: "redis://127.0.0.1:1/0", mappingFile: MAPPING_FILE }),
    ).rejects.toBeInstanceOf(DataSourceError);
  });
});

describe.skipIf(!ADMIN)("golden questions on Redis", () => {
  interface Case {
    id: string;
    compare?: CompareMode;
    key_columns?: string[];
    sql?: string | Record<string, string | undefined>;
  }
  const golden = parse(readFileSync(path.join(FIXTURE, "golden.yaml"), "utf8")) as { cases: Case[] };
  const cases = golden.cases.filter((c) => c.sql);
  const vars = periodVariables(TODAY);
  const model = SemanticModel.load(MODEL, "sqlite", TODAY);
  const policy = {
    dialect: "sqlite" as const,
    allowedTables: new Set(model.tables),
    tableNames: model.tableNames(),
    sensitiveColumns: model.sensitiveColumns(),
  };
  let redisDs: RedisDataSource;
  let liteDs: SqliteDataSource;
  beforeAll(async () => {
    redisDs = await RedisDataSource.connect({ url: readerUrl(ADMIN!), mappingFile: MAPPING_FILE });
    liteDs = new SqliteDataSource(SQLITE_DB);
  });
  afterAll(async () => {
    await redisDs?.close();
    await liteDs?.close();
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s gives the same answer as SQLite", async (_id, c) => {
    const sql = typeof c.sql === "string" ? c.sql : c.sql!.sqlite!;
    const g = checkSql(fillTemplate(sql, vars), policy);
    expect(g.issues).toEqual([]);
    const opts = { maxRows: 5000, timeoutMs: 30_000 };
    const [r, l] = await Promise.all([redisDs.execute(g.sql, opts), liteDs.execute(g.sql, opts)]);
    const score = compareResults(r, l, c.compare ?? "set", c.key_columns);
    expect(score.reason).toBe(score.pass ? score.reason : "match");
    expect(score.pass).toBe(true);
  });
});

describe.skipIf(!ADMIN)("agent on Redis with row security", () => {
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
        database: { kind: "redis", url: readerUrl(ADMIN!), path: MAPPING_FILE },
        dialect: "sqlite",
        semanticModelPath: MODEL,
        today: TODAY,
        policy: SecurityPolicy.parse({}),
      },
      dataSource: await RedisDataSource.connect({ url: readerUrl(ADMIN!), mappingFile: MAPPING_FILE }),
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
