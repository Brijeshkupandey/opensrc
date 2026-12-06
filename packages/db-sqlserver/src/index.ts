/**
 * @asksafe/db-sqlserver — Microsoft SQL Server and Azure SQL adapter.
 *
 * Importing this package registers the database kind "sqlserver":
 *   ASKSAFE_DB=sqlserver DATABASE_URL=sqlserver://reader:secret@host:1433/sales DB_SCHEMA=dbo
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { SqlServerDataSource } from "./sqlserver.js";

export {
  SqlServerDataSource,
  displayName,
  normaliseValue,
  parseConnection,
  type SqlServerOptions,
} from "./sqlserver.js";
export { importSqliteIntoSqlServer, type ImportResult } from "./import-sqlite.js";

registerDataSource("sqlserver", async (db) => {
  if (!db.url)
    throw new DataSourceError(
      "DB_ERROR",
      "SQL Server requires DATABASE_URL (sqlserver://user:password@host:1433/database).",
    );
  return SqlServerDataSource.connect({ url: db.url, schema: db.schema, poolMax: db.poolMax });
});
