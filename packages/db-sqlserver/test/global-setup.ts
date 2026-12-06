/**
 * SQL Server adapter tests need a SQL Server (2017+) or Azure SQL Edge server. Set MSSQL_TEST_URL to an admin
 * URL, e.g. sqlserver://sa:Secret%23123@127.0.0.1:1433/master?trustServerCertificate=true; without it the live
 * tests skip.
 *
 * Setup: seeds the SQLite demo database, creates database "asksafe", copies the data into schema "asksafe_test"
 * and creates a login "asksafe_reader" with SELECT on that schema only.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import sql from "mssql";
import { importSqliteIntoSqlServer } from "../src/import-sqlite.js";
import { parseConnection } from "../src/sqlserver.js";

export const SQLITE_DB = path.resolve(import.meta.dirname, "..", ".data", "test.db");
export const READER_PASSWORD = "Reader#2026-pw";

export function databaseUrl(admin: string, db: string, user?: { name: string; password: string }): string {
  const u = new URL(admin);
  u.pathname = `/${db}`;
  if (user) {
    u.username = encodeURIComponent(user.name);
    u.password = encodeURIComponent(user.password);
  }
  return u.toString();
}

export default async function setup() {
  const admin = process.env.MSSQL_TEST_URL;
  if (!admin) return;
  const fixture = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales/seed.ts");
  if (!existsSync(SQLITE_DB) || process.env.RESEED === "1") {
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "--import",
        "tsx",
        "-e",
        `import(${JSON.stringify(fixture)}).then((m) => m.seedDatabase(${JSON.stringify(SQLITE_DB)}, "2026-10-22"))`,
      ],
      { stdio: "inherit" },
    );
  }
  const master = new sql.ConnectionPool(parseConnection(admin) as sql.config);
  await master.connect();
  try {
    await master.request().batch("IF DB_ID('asksafe') IS NULL CREATE DATABASE asksafe");
    await master
      .request()
      .batch(
        `IF SUSER_ID('asksafe_reader') IS NULL CREATE LOGIN asksafe_reader WITH PASSWORD = '${READER_PASSWORD}', CHECK_POLICY = OFF`,
      );
  } finally {
    await master.close();
  }
  const dbUrl = databaseUrl(admin, "asksafe");
  await importSqliteIntoSqlServer(SQLITE_DB, dbUrl, { schema: "asksafe_test", replace: true });
  const db = new sql.ConnectionPool(parseConnection(dbUrl) as sql.config);
  await db.connect();
  try {
    await db
      .request()
      .batch(
        "IF USER_ID('asksafe_reader') IS NULL CREATE USER asksafe_reader FOR LOGIN asksafe_reader; " +
          "ALTER USER asksafe_reader WITH DEFAULT_SCHEMA = asksafe_test; " +
          "GRANT SELECT ON SCHEMA::asksafe_test TO asksafe_reader;",
      );
  } finally {
    await db.close();
  }
}
