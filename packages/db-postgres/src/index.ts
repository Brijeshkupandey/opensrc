/**
 * @asksafe/db-postgres — PostgreSQL adapter.
 *
 * Importing this package registers the database kind "postgres":
 *   ASKSAFE_DB=postgres DATABASE_URL=postgres://reader:secret@host:5432/db DB_SCHEMA=public
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { PostgresDataSource } from "./postgres.js";

export { PostgresDataSource, displayName, type PostgresOptions } from "./postgres.js";
export { importSqliteIntoPostgres, type ImportResult } from "./import-sqlite.js";

registerDataSource("postgres", async (db) => {
  if (!db.url)
    throw new DataSourceError(
      "DB_ERROR",
      "PostgreSQL requires DATABASE_URL (postgres://user:password@host:5432/db).",
    );
  return PostgresDataSource.connect({ url: db.url, schema: db.schema, poolMax: db.poolMax });
});
