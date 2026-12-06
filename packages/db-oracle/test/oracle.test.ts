/**
 * Oracle adapter against a live Oracle Database (e.g. the gvenzl/oracle-free container used in CI).
 * Set ORACLE_TEST_USER, ORACLE_TEST_PASSWORD and ORACLE_TEST_CONNECT (host:1521/FREEPDB1); without them
 * these tests skip. The test user gets a few small tables in its own schema.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import oracledb from "oracledb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkSql, DataSourceError, RowSecurity, SemanticModel } from "@asksafe/core";
import { OracleDataSource } from "../src/index.js";

const USER = process.env.ORACLE_TEST_USER;
const PASSWORD = process.env.ORACLE_TEST_PASSWORD;
const CONNECT = process.env.ORACLE_TEST_CONNECT;
const enabled = !!(USER && PASSWORD && CONNECT);

const SETUP = [
  `CREATE TABLE REGIONS (REGION_ID NUMBER(5) PRIMARY KEY, REGION_NAME VARCHAR2(40) NOT NULL)`,
  `CREATE TABLE CUSTOMERS (CUSTOMER_ID NUMBER(10) PRIMARY KEY, CUSTOMER_NAME VARCHAR2(80) NOT NULL,
     REGION_ID NUMBER(5) NOT NULL REFERENCES REGIONS(REGION_ID), PHONE VARCHAR2(20), CREATED_DATE DATE NOT NULL)`,
  `CREATE TABLE USER_REGION_ACCESS (USER_ID VARCHAR2(40) NOT NULL, REGION_KEY VARCHAR2(10) NOT NULL)`,
  `INSERT INTO REGIONS VALUES (1, 'East')`,
  `INSERT INTO REGIONS VALUES (2, 'West')`,
  `INSERT INTO REGIONS VALUES (3, 'North')`,
  `INSERT INTO CUSTOMERS VALUES (10, 'Acme', 1, '555-0101', DATE '2026-01-15')`,
  `INSERT INTO CUSTOMERS VALUES (11, 'Globex', 2, '555-0102', DATE '2026-02-15')`,
  `INSERT INTO CUSTOMERS VALUES (12, 'Initech', 2, '555-0103', DATE '2026-03-15')`,
  `INSERT INTO CUSTOMERS VALUES (13, 'Umbrella', 3, '555-0104', DATE '2026-04-15')`,
  `INSERT INTO USER_REGION_ACCESS VALUES ('ALICE', '1')`,
  `INSERT INTO USER_REGION_ACCESS VALUES ('CAROL', '2')`,
  `INSERT INTO USER_REGION_ACCESS VALUES ('CAROL', '3')`,
];

const VOCABULARY = `name: Oracle test
entities:
  - table: REGIONS
    label: Region
    columns:
      - { name: REGION_ID, label: Region ID }
      - { name: REGION_NAME, label: Region }
  - table: CUSTOMERS
    label: Customer
    columns:
      - { name: CUSTOMER_ID, label: Customer ID }
      - { name: CUSTOMER_NAME, label: Customer }
      - { name: REGION_ID, label: Region ID }
      - { name: PHONE, label: Phone }
      - { name: CREATED_DATE, label: Created, format: date }
relationships:
  - { from: CUSTOMERS.REGION_ID, to: REGIONS.REGION_ID }
`;

describe.skipIf(!enabled)("OracleDataSource (live)", () => {
  let ds: OracleDataSource;

  beforeAll(async () => {
    const conn = await oracledb.getConnection({ user: USER, password: PASSWORD, connectString: CONNECT });
    try {
      for (const t of ["CUSTOMERS", "USER_REGION_ACCESS", "REGIONS"])
        await conn.execute(
          `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${t} PURGE'; EXCEPTION WHEN OTHERS THEN NULL; END;`,
        );
      for (const sql of SETUP) await conn.execute(sql);
      await conn.commit();
    } finally {
      await conn.close();
    }
    ds = await OracleDataSource.connect({
      user: USER!,
      password: PASSWORD!,
      connectString: CONNECT!,
      poolMax: 2,
    });
  });
  afterAll(() => ds?.close());

  it("reads the catalogue", async () => {
    expect(ds.dialect).toBe("oracle");
    expect(await ds.listTables()).toEqual(expect.arrayContaining(["CUSTOMERS", "REGIONS"]));
    const t = await ds.describeTable("customers");
    expect(t?.columns.find((c) => c.name === "CUSTOMER_ID")?.isPrimaryKey).toBe(true);
    expect(t?.foreignKeys).toEqual(
      expect.arrayContaining([
        { fromTable: "CUSTOMERS", fromColumn: "REGION_ID", toTable: "REGIONS", toColumn: "REGION_ID" },
      ]),
    );
    expect(await ds.sampleValues("REGIONS", "REGION_NAME", 2)).toHaveLength(2);
    await ds.ping();
  });

  it("returns rows with dates as text and detects truncation", async () => {
    const r = await ds.execute("SELECT CUSTOMER_ID, CREATED_DATE FROM CUSTOMERS ORDER BY CUSTOMER_ID", {
      maxRows: 3,
      timeoutMs: 10_000,
    });
    expect(r.columns).toEqual(["CUSTOMER_ID", "CREATED_DATE"]);
    expect(r.rowCount).toBe(3);
    expect(r.truncated).toBe(true);
    expect(r.rows[0]).toMatchObject({ CUSTOMER_ID: 10, CREATED_DATE: "2026-01-15" });
  });

  it("runs every query in a read-only transaction", async () => {
    await expect(
      ds.execute("DELETE FROM CUSTOMERS", { maxRows: 1, timeoutMs: 10_000 }),
    ).rejects.toBeInstanceOf(DataSourceError);
    const n = await ds.execute("SELECT COUNT(*) AS N FROM CUSTOMERS", { maxRows: 1, timeoutMs: 10_000 });
    expect(n.rows[0]!.N).toBe(4);
  });

  it("classifies invalid SQL and compiles valid SQL", async () => {
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    expect((await ds.compile("SELECT NOPE FROM REGIONS")).ok).toBe(false);
    await expect(
      ds.execute("SELECT NOPE FROM REGIONS", { maxRows: 1, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({
      code: "SQL_INVALID",
    });
  });

  it("stops queries that exceed the time limit", async () => {
    await expect(
      ds.execute("SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c", {
        maxRows: 1,
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "QUERY_TIMEOUT" });
    // The pool still works afterwards.
    expect((await ds.execute("SELECT 1 AS X FROM dual", { maxRows: 1, timeoutMs: 10_000 })).rows[0]!.X).toBe(
      1,
    );
  });

  it("runs trusted lookups and applies row security with masking", async () => {
    const keys = await ds.lookup("SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id", {
      user_id: "CAROL",
    });
    expect(keys.map((k) => k.REGION_KEY).sort()).toEqual(["2", "3"]);

    const dir = mkdtempSync(path.join(tmpdir(), "ora-"));
    writeFileSync(path.join(dir, "vocabulary.yaml"), VOCABULARY);
    const model = SemanticModel.load(path.join(dir, "vocabulary.yaml"), "oracle", "2026-10-22");
    const rs = new RowSecurity(
      {
        keyLabel: "region",
        entitlementsSql: "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id",
        tables: { CUSTOMERS: { filter: "REGION_ID IN ({{keys}})", mask: { PHONE: "last4" } } },
      },
      model,
      "oracle",
      ds.baseQualifier,
    );
    const policy = {
      dialect: "oracle" as const,
      allowedTables: new Set(model.tables),
      sensitiveColumns: new Map(),
    };
    const g = checkSql("SELECT CUSTOMER_NAME, PHONE FROM CUSTOMERS ORDER BY CUSTOMER_ID", policy);
    expect(g.ok).toBe(true);
    const sql = rs.apply(g.sql, g.tables, { userId: "CAROL", all: false, keys: ["2", "3"] });
    const r = await ds.execute(sql, { maxRows: 100, timeoutMs: 10_000 });
    expect(r.rows.map((x) => x.CUSTOMER_NAME)).toEqual(["Globex", "Initech", "Umbrella"]);
    expect(r.rows[0]!.PHONE).toBe("****0102");
  });
});
