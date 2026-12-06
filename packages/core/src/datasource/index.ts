import type { AgentConfig, DatabaseConfig } from "../config.js";
import { SqliteDataSource } from "./sqlite.js";
import { DataSourceError, type DataSource } from "./types.js";

export * from "./types.js";
export { SqliteDataSource } from "./sqlite.js";

/** Creates a data source from the database settings. Adapters must open read-only connections. */
export type DataSourceFactory = (db: DatabaseConfig, config: AgentConfig) => Promise<DataSource>;

const factories = new Map<string, DataSourceFactory>();

/**
 * Register a database adapter under a kind name. Adapter packages call this when imported,
 * e.g. `import "@asksafe/db-postgres"` registers "postgres".
 */
export function registerDataSource(kind: string, factory: DataSourceFactory): void {
  factories.set(kind, factory);
}

/** Database kinds currently registered. */
export function registeredDataSources(): string[] {
  return [...factories.keys()].sort();
}

registerDataSource("sqlite", async (db) => {
  if (!db.path) throw new DataSourceError("DB_ERROR", "SQLite requires a database file path.");
  return new SqliteDataSource(db.path);
});

/**
 * Create the configured data source. Unknown kinds are loaded from the adapter package
 * `@asksafe/db-<kind>` when it is installed.
 */
export async function createDataSource(config: AgentConfig): Promise<DataSource> {
  const kind = config.database.kind;
  if (!factories.has(kind)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(kind))
      throw new DataSourceError("DB_ERROR", `Invalid database kind "${kind}".`);
    try {
      await import(`@asksafe/db-${kind}`);
    } catch {
      // reported below
    }
  }
  const factory = factories.get(kind);
  if (!factory)
    throw new DataSourceError(
      "DB_ERROR",
      `No adapter for database kind "${kind}". Install @asksafe/db-${kind} (available: ${registeredDataSources().join(", ")}).`,
    );
  return factory(config.database, config);
}
