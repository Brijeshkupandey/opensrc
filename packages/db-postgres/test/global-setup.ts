/**
 * Postgres adapter tests need a PostgreSQL server. Set PG_TEST_URL to an admin connection URL of an
 * empty test database (e.g. postgres://postgres@127.0.0.1:5432/asksafe_test); without it the tests skip.
 *
 * Setup: seeds the SQLite demo database, copies it into schema "asksafe_test" and creates a read-only
 * role "asksafe_reader" (password "reader") with SELECT on that schema only.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { importSqliteIntoPostgres } from "../src/import-sqlite.js";

export const SQLITE_DB = path.resolve(import.meta.dirname, "..", ".data", "test.db");

export default async function setup() {
  const url = process.env.PG_TEST_URL;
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
  await importSqliteIntoPostgres(SQLITE_DB, url, { schema: "asksafe_test", replace: true });
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const exists = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'asksafe_reader'");
    if (!exists.rowCount) await c.query("CREATE ROLE asksafe_reader LOGIN PASSWORD 'reader'");
    await c.query("GRANT USAGE ON SCHEMA asksafe_test TO asksafe_reader");
    await c.query("GRANT SELECT ON ALL TABLES IN SCHEMA asksafe_test TO asksafe_reader");
  } finally {
    await c.end();
  }
}
