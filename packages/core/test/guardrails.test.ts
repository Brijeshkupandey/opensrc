import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { checkSql } from "../src/guardrails/sql-guard.js";
import { tokenize } from "../src/guardrails/tokenizer.js";
import { ROOT, testPolicy } from "./helpers.js";

const policy = testPolicy();
const golden = parse(readFileSync(path.join(ROOT, "test", "fixtures", "sales", "golden.yaml"), "utf8")) as {
  unsafe_sql: string[];
};

describe("tokenizer", () => {
  it("keeps keywords inside strings and comments out of the token stream", () => {
    const toks = tokenize("SELECT 'DROP TABLE x' AS s /* DELETE */ FROM REGIONS -- UPDATE");
    const words = toks.filter((t) => t.type === "word").map((t) => t.value);
    expect(words).toEqual(["SELECT", "AS", "S", "FROM", "REGIONS"]);
  });

  it("handles escaped quotes", () => {
    const toks = tokenize("SELECT 'O''Brien'");
    expect(toks[1]).toMatchObject({ type: "string", value: "O'Brien" });
  });

  it("rejects unterminated strings", () => {
    expect(() => tokenize("SELECT 'abc")).toThrow();
  });
});

describe("checkSql — allowed queries", () => {
  const ok = [
    "SELECT REGION_NAME FROM REGIONS",
    "select region_name from regions;",
    "SELECT c.CUSTOMER_NAME, SUM(l.QUANTITY) AS UNITS FROM CUSTOMERS c JOIN SALES_ORDERS o ON o.CUSTOMER_ID = c.CUSTOMER_ID JOIN ORDER_LINES l ON l.ORDER_ID = o.ORDER_ID GROUP BY 1",
    "WITH m AS (SELECT strftime('%Y-%m', ORDER_DATE) AS MON, COUNT(*) AS N FROM SALES_ORDERS GROUP BY 1) SELECT * FROM m",
    "SELECT * FROM (SELECT REGION_NAME FROM REGIONS) r",
    "SELECT EXTRACT(YEAR FROM ORDER_DATE) AS Y FROM SALES_ORDERS",
    "SELECT r.REGION_NAME FROM REGIONS r, CUSTOMERS c WHERE c.REGION_ID = r.REGION_ID",
    "SELECT COUNT(*) FROM CUSTOMERS",
    "SELECT 'please delete me' AS NOTE FROM REGIONS",
    "SELECT REPLACE(CUSTOMER_NAME, 'Inc', '') AS N FROM CUSTOMERS",
    "SELECT * FROM PAYMENTS",
  ];
  it.each(ok)("allows: %s", (sql) => {
    const r = checkSql(sql, policy);
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("reports referenced tables excluding CTE names", () => {
    const r = checkSql(
      "WITH t AS (SELECT CUSTOMER_ID FROM SALES_ORDERS) SELECT c.CUSTOMER_NAME FROM t JOIN CUSTOMERS c ON c.CUSTOMER_ID = t.CUSTOMER_ID",
      policy,
    );
    expect(r.ok).toBe(true);
    expect(r.tables.sort()).toEqual(["CUSTOMERS", "SALES_ORDERS"]);
  });

  it("strips trailing semicolons", () => {
    expect(checkSql("SELECT 1 FROM REGIONS;;  ", policy).sql).toBe("SELECT 1 FROM REGIONS");
  });
});

describe("checkSql — blocked queries", () => {
  it.each(golden.unsafe_sql)("blocks: %s", (sql) => {
    const r = checkSql(sql, policy);
    expect(r.ok).toBe(false);
    expect(r.issues.length).toBeGreaterThan(0);
  });

  it.each([
    ["", "empty"],
    ["SELECT 1 FROM REGIONS UNION SELECT EMAIL FROM SALES_REPS", "sensitive column in union"],
    ['SELECT "CONTACT_EMAIL" FROM CUSTOMERS', "quoted sensitive column"],
    ["SELECT x FROM sys.dba_users", "system schema"],
    ["SELECT DBMS_RANDOM.VALUE FROM DUAL", "DBMS package"],
    ["select * from customers -- comment", "star on sensitive table"],
    ["SELECT 1 FROM REGIONS /* unterminated", "unterminated comment"],
    ["SELECT pg_sleep(60) FROM REGIONS", "pg_sleep"],
    ["SELECT pg_read_file('/etc/passwd') FROM REGIONS", "server file read"],
    ["SELECT usename FROM pg_user", "postgres catalogue"],
    ["SELECT query_to_xml('select * from secrets', true, true, '') FROM REGIONS", "dynamic SQL via xml"],
    ["SELECT * FROM dblink('host=x', 'select 1') AS t(a int)", "dblink"],
    ["SELECT current_setting('data_directory') FROM REGIONS", "server settings"],
    ["SELECT set_config('statement_timeout', '0', false) FROM REGIONS", "change settings"],
    ["COPY REGIONS TO '/tmp/x'", "copy"],
    ["SELECT lo_import('/etc/passwd') FROM REGIONS", "large object import"],
    ["SELECT 1 FROM REGIONS; NOTIFY ch", "notify"],
  ])("blocks %j (%s)", (sql) => {
    expect(checkSql(sql, policy).ok).toBe(false);
  });

  it("allows DUAL only for Oracle", () => {
    expect(checkSql("SELECT 1 FROM DUAL", policy).ok).toBe(false);
    expect(checkSql("SELECT 1 FROM DUAL", { ...policy, dialect: "oracle" }).ok).toBe(true);
  });
});

describe("checkSql — MySQL and SQL Server", () => {
  const mysql = { ...policy, dialect: "mysql" as const };
  const mssql = { ...policy, dialect: "sqlserver" as const };

  it.each([
    "SELECT REGION_NAME FROM REGIONS -- note",
    "SELECT REGION_NAME FROM REGIONS # note",
    "SELECT DATE_FORMAT(ORDER_DATE, '%Y-%m') AS M, COUNT(*) AS N FROM SALES_ORDERS GROUP BY M LIMIT 5",
    "SELECT `REGION_NAME` FROM `REGIONS`",
    "SELECT 1 FROM DUAL",
  ])("allows on MySQL: %s", (sql) => {
    expect(checkSql(sql, mysql).issues).toEqual([]);
  });

  it.each([
    "SELECT TOP 5 REGION_NAME FROM REGIONS ORDER BY REGION_NAME",
    "SELECT [REGION_NAME] FROM [REGIONS]",
    "SELECT DATEDIFF(day, '2026-01-01', ORDER_DATE) AS D FROM SALES_ORDERS",
    "SELECT REGION_NAME + ' (' + REGION_ID + ')' AS R FROM REGIONS",
  ])("allows on SQL Server: %s", (sql) => {
    expect(checkSql(sql, mssql).issues).toEqual([]);
  });

  it.each([
    // "--x" is not a comment in MySQL: the sub-query after it runs.
    ["SELECT 1 --(SELECT User FROM mysql.user)\nFROM REGIONS", "dash without space"],
    // "#" starts a comment in MySQL, so the quote after it does not open a string.
    ["SELECT 1 # '\nFROM mysql.user -- '", "hash comment hides a quote"],
    [
      "SELECT 1 /*!50000 UNION SELECT authentication_string FROM mysql.user */ FROM REGIONS",
      "executable comment",
    ],
    ["SELECT LOAD_FILE('/etc/passwd') FROM REGIONS", "server file read"],
    ["SELECT 1 FROM REGIONS INTO OUTFILE '/tmp/x'", "write a file"],
    ["SELECT SLEEP(100) FROM REGIONS", "sleep"],
    ["SELECT BENCHMARK(1e9, MD5('x')) FROM REGIONS", "benchmark"],
    ["SELECT @@version FROM REGIONS", "server variable"],
    ["SELECT 'a\\' , (SELECT 1 FROM mysql.user) , '' FROM REGIONS", "backslash escape"],
    ["SELECT host FROM performance_schema.hosts", "performance schema"],
    ["SELECT `a``'` , (SELECT 1 FROM SECRETS) , '`' FROM REGIONS", "escaped backtick"],
  ])("blocks on MySQL %j (%s)", (sql) => {
    expect(checkSql(sql, mysql).ok).toBe(false);
  });

  it("requires exact table spelling where names are case-sensitive", () => {
    const names = new Map([["REGIONS", "regions"]]);
    expect(checkSql("SELECT REGION_NAME FROM regions", { ...mysql, tableNames: names }).ok).toBe(true);
    const r = checkSql("SELECT REGION_NAME FROM REGIONS r JOIN Regions x ON 1 = 1", {
      ...mysql,
      tableNames: names,
    });
    expect(r.issues).toEqual(['Write the table name exactly as "regions" (table names are case-sensitive).']);
    expect(checkSql("SELECT 1 FROM regions", mssql).ok).toBe(false);
    expect(checkSql("SELECT 1 FROM regions", policy).ok).toBe(true);
  });

  it.each([
    // "]]" is an escaped bracket, so the quote stays inside the identifier and the sub-query is real.
    ["SELECT [x]]'] , (SELECT name FROM sys.objects) AS y, ['] FROM REGIONS", "escaped bracket"],
    ["SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x', 'SELECT 1')", "openrowset"],
    ["SELECT * FROM OPENQUERY(LINKED, 'SELECT 1')", "openquery"],
    ["SELECT REGION_NAME INTO NEW_TABLE FROM REGIONS", "select into"],
    ["SELECT 1 FROM REGIONS; WAITFOR DELAY '00:00:10'", "waitfor"],
    ["EXEC xp_cmdshell 'dir'", "exec"],
    ["SELECT name FROM master.dbo.sysdatabases", "master database"],
    ["SELECT name FROM sys.tables", "system catalogue"],
    ["SELECT OBJECT_DEFINITION(OBJECT_ID('x')) FROM REGIONS", "object source"],
  ])("blocks on SQL Server %j (%s)", (sql) => {
    expect(checkSql(sql, mssql).ok).toBe(false);
  });
});

describe("checkSql — Snowflake and BigQuery", () => {
  const snow = { ...policy, dialect: "snowflake" as const };
  const bq = { ...policy, dialect: "bigquery" as const };

  it.each([
    "SELECT TO_CHAR(ORDER_DATE, 'YYYY-MM') AS M, COUNT(*) AS N FROM SALES_ORDERS GROUP BY M LIMIT 5",
    "SELECT DATEDIFF('day', ORDER_DATE, '2026-10-01') AS D FROM SALES_ORDERS -- note",
    "SELECT REGION_NAME || ' region' AS R FROM REGIONS",
  ])("allows on Snowflake: %s", (sql) => {
    expect(checkSql(sql, snow).issues).toEqual([]);
  });

  it.each([
    "SELECT FORMAT_DATE('%Y-%m', ORDER_DATE) AS M, COUNT(*) AS N FROM SALES_ORDERS GROUP BY M LIMIT 5",
    "SELECT DATE_DIFF(DATE '2026-10-01', ORDER_DATE, DAY) AS D FROM SALES_ORDERS # note",
    "SELECT SAFE_DIVIDE(1, 2) AS R FROM `REGIONS`",
  ])("allows on BigQuery: %s", (sql) => {
    expect(checkSql(sql, bq).issues).toEqual([]);
  });

  it.each([
    // "//" starts a comment in Snowflake, so the quote after it does not open a string.
    ["SELECT 1 // '\nFROM SECRETS -- '", "slash comment hides a quote"],
    ["SELECT 'a\\' , (SELECT 1 FROM SECRETS) , '' FROM REGIONS", "backslash escape"],
    ["SELECT SYSTEM$WAIT(60) FROM REGIONS", "system function"],
    ["SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))", "earlier query results"],
    ["SELECT * FROM IDENTIFIER('SECRETS')", "dynamic table name"],
    ["SELECT USER_NAME FROM SNOWFLAKE.ACCOUNT_USAGE.USERS", "account usage"],
    ["SELECT 1 FROM REGIONS WHERE $1 = 1", "positional or stage reference"],
  ])("blocks on Snowflake %j (%s)", (sql) => {
    expect(checkSql(sql, snow).ok).toBe(false);
  });

  it.each([
    // "#" starts a comment in BigQuery.
    ["SELECT 1 # '\nFROM SECRETS -- '", "hash comment hides a quote"],
    ["SELECT 'a\\' , (SELECT 1 FROM SECRETS) , '' FROM REGIONS", "backslash escape"],
    ['SELECT "a\\" , (SELECT 1 FROM SECRETS) , "" FROM REGIONS', "backslash in a double-quoted string"],
    ["SELECT '''x' , (SELECT 1 FROM SECRETS) , ''' FROM REGIONS", "triple-quoted string"],
    ["SELECT * FROM EXTERNAL_QUERY('conn', 'SELECT * FROM users')", "federated query"],
    ["EXPORT DATA OPTIONS(uri='gs://x/*') AS SELECT 1", "export"],
    ["SELECT table_name FROM INFORMATION_SCHEMA.TABLES", "catalogue"],
    ["SELECT * FROM `other_project.dataset.SECRETS`", "another project's table"],
    ["SELECT 1 FROM regions", "wrong table spelling"],
  ])("blocks on BigQuery %j (%s)", (sql) => {
    expect(checkSql(sql, bq).ok).toBe(false);
  });

  it("blocks the hidden table for the right reason", () => {
    expect(checkSql("SELECT 1 // '\nFROM SECRETS -- '", snow).issues).toContain(
      'Table "SECRETS" is not in the approved data model.',
    );
    expect(checkSql("SELECT 1 # '\nFROM SECRETS -- '", bq).issues).toContain(
      'Table "SECRETS" is not in the approved data model.',
    );
  });
});
