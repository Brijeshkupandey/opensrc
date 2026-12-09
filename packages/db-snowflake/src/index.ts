/**
 * @asksafe/db-snowflake — Snowflake adapter.
 *
 * Importing this package registers the database kind "snowflake":
 *   database: { kind: snowflake, url: "${DATABASE_URL}" }
 *   DATABASE_URL=snowflake://ASKSAFE_READER:secret@ORG-ACCOUNT/SALES_DB/PUBLIC?warehouse=REPORTING_WH&role=ASKSAFE_READ
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { SnowflakeDataSource } from "./snowflake.js";

export {
  SnowflakeDataSource,
  normaliseValue,
  parseSnowflakeUrl,
  type SfConnection,
  type SfPool,
  type SfStatement,
  type SnowflakeOptions,
  type SnowflakeSettings,
} from "./snowflake.js";

registerDataSource("snowflake", async (db) => {
  if (!db.url)
    throw new DataSourceError(
      "DB_ERROR",
      "Snowflake requires DATABASE_URL (snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA).",
    );
  return SnowflakeDataSource.connect({ url: db.url, schema: db.schema, poolMax: db.poolMax });
});
