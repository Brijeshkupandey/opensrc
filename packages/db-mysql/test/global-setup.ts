/**
 * MySQL adapter tests need a MySQL 8 or MariaDB server. Set MYSQL_TEST_URL to an admin connection URL
 * (e.g. mysql://root:secret@127.0.0.1:3306/); without it the tests skip.
 *
 * Setup: seeds the SQLite demo database, copies it into database "asksafe_test" and creates a read-only
 * account "asksafe_reader" (password "reader") with SELECT on that database only.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import mysql from "mysql2/promise";
import { importSqliteIntoMysql } from "../src/import-sqlite.js";

export const SQLITE_DB = path.resolve(import.meta.dirname, "..", ".data", "test.db");

export default async function setup() {
  const url = process.env.MYSQL_TEST_URL;
  if (!url) return;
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
  await importSqliteIntoMysql(SQLITE_DB, url, { database: "asksafe_test", replace: true });
  const c = await mysql.createConnection({ uri: url });
  try {
    await c.query("CREATE USER IF NOT EXISTS 'asksafe_reader'@'%' IDENTIFIED BY 'reader'");
    await c.query("GRANT SELECT ON asksafe_test.* TO 'asksafe_reader'@'%'");
  } finally {
    await c.end();
  }
}
