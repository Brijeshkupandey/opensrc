/**
 * @asksafe/db-redis — Redis adapter.
 *
 * Importing this package registers the database kind "redis":
 *   database: { kind: redis, url: "${REDIS_URL}", path: ./redis-tables.yaml }
 *
 * `path` is the mapping file that says which keys form which table (see mapping.ts). The adapter reads those
 * keys with read-only commands into a SQLite snapshot and answers from it; the AI writes SQLite SQL.
 */
import { DataSourceError, registerDataSource } from "@asksafe/core";
import { RedisDataSource } from "./redis.js";

export { RedisDataSource, type RedisOptions } from "./redis.js";
export { RedisReader, READ_ONLY_COMMANDS } from "./reader.js";
export {
  RedisMapping,
  COLUMN_TYPES,
  columnsOf,
  loadMapping,
  mappingYaml,
  parseMapping,
  type ColumnType,
  type TableMapping,
} from "./mapping.js";
export { draftMapping, inferMapping, inferType, type DraftOptions, type MappingDraft } from "./infer.js";
export { buildSnapshot, convert, pick, type SnapshotStats } from "./snapshot.js";
export { importSqliteIntoRedis, type RedisImportResult } from "./import-sqlite.js";

registerDataSource("redis", async (db) => {
  if (!db.url)
    throw new DataSourceError("DB_ERROR", "Redis requires DATABASE_URL (redis://user:password@host:6379/0).");
  return RedisDataSource.connect({ url: db.url, mappingFile: db.path });
});
