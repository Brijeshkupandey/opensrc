/**
 * @asksafe/db-mysql — MySQL 8 and MariaDB adapter.
 *
 * Importing this package registers the database kind "mysql":
 *   ASKSAFE_DB=mysql DATABASE_URL=mysql://reader:secret@host:3306/sales
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { MysqlDataSource } from "./mysql.js";

export { MysqlDataSource, displayName, type MysqlOptions } from "./mysql.js";
export { importSqliteIntoMysql, type ImportResult } from "./import-sqlite.js";

registerDataSource("mysql", async (db) => {
  if (!db.url)
    throw new DataSourceError(
      "DB_ERROR",
      "MySQL requires DATABASE_URL (mysql://user:password@host:3306/db).",
    );
  return MysqlDataSource.connect({ url: db.url, database: db.schema, poolMax: db.poolMax });
});
