/**
 * @asksafe/db-bigquery — Google BigQuery adapter.
 *
 * Importing this package registers the database kind "bigquery":
 *   database: { kind: bigquery, url: "bigquery://PROJECT/DATASET?location=US&maximumBytesBilled=10000000000" }
 * Credentials come from Application Default Credentials (gcloud auth application-default login, or
 * GOOGLE_APPLICATION_CREDENTIALS) or `keyFile=` in the URL.
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { BigQueryDataSource } from "./bigquery.js";

export {
  BigQueryDataSource,
  normaliseValue,
  parseBigQueryUrl,
  type BigQueryOptions,
  type BigQuerySettings,
  type BqClient,
  type BqJob,
} from "./bigquery.js";

registerDataSource("bigquery", async (db) => {
  if (!db.url)
    throw new DataSourceError("DB_ERROR", "BigQuery requires DATABASE_URL (bigquery://PROJECT/DATASET).");
  return BigQueryDataSource.connect({ url: db.url, dataset: db.schema });
});
