/**
 * @asksafe/db-oracle — Oracle Database adapter (node-oracledb Thin mode, no Instant Client needed).
 *
 * Importing this package registers the database kind "oracle":
 *   ASKSAFE_DB=oracle DB_USER=... DB_PASSWORD=... DB_CONNECT_STRING=host:1521/service DB_SCHEMA=OWNER
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { OracleDataSource } from "./oracle.js";

export { OracleDataSource, type OracleOptions } from "./oracle.js";

registerDataSource("oracle", async (db) => {
  const { user, password, connectString, schema, poolMax } = db;
  if (!user || !password || !connectString)
    throw new DataSourceError("DB_ERROR", "Oracle requires DB_USER, DB_PASSWORD and DB_CONNECT_STRING.");
  return OracleDataSource.connect({ user, password, connectString, schema, poolMax: poolMax ?? 4 });
});
