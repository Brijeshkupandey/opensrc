/**
 * Redis data source.
 *
 * Redis has no SQL, so the adapter never asks Redis to run a query. It reads the keys named in the mapping
 * file with read-only commands into a private SQLite snapshot (refreshed when older than refreshSeconds) and
 * runs the guarded SQL there with the standard read-only SQLite engine: timeouts, cancellation, row security
 * and masking all work as for SQLite. The AI model writes SQLite SQL.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DataSourceError,
  SqliteDataSource,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "@asksafe/core";
import { inferMapping } from "./infer.js";
import { loadMapping, type RedisMapping } from "./mapping.js";
import { RedisReader } from "./reader.js";
import { buildSnapshot, type SnapshotStats } from "./snapshot.js";

export interface RedisOptions {
  /** redis://user:password@host:6379/0 or rediss:// for TLS. */
  url: string;
  /** Mapping file (redis-tables.yaml). Without it the mapping is drafted from the keys. */
  mappingFile?: string;
  /** A mapping given directly (takes precedence over mappingFile). */
  mapping?: RedisMapping;
}

export class RedisDataSource implements DataSource {
  readonly dialect = "sqlite" as const;
  readonly baseQualifier = "main";
  private current?: SqliteDataSource;
  private stats?: SnapshotStats;
  private refreshing?: Promise<void>;
  private seq = 0;
  private readonly dir = mkdtempSync(path.join(tmpdir(), "asksafe-redis-"));

  private constructor(
    private readonly reader: RedisReader,
    readonly mapping: RedisMapping,
  ) {}

  static async connect(opts: RedisOptions): Promise<RedisDataSource> {
    const reader = await RedisReader.connect(opts.url);
    try {
      const mapping =
        opts.mapping ?? (opts.mappingFile ? loadMapping(opts.mappingFile) : await inferMapping(reader));
      const ds = new RedisDataSource(reader, mapping);
      await ds.refresh();
      return ds;
    } catch (err) {
      await reader.close();
      throw err;
    }
  }

  get description(): string {
    const n = Object.keys(this.mapping.tables).length;
    const at = this.stats ? ` · snapshot ${this.stats.builtAt.toISOString().slice(11, 19)} UTC` : "";
    return `Redis (${this.reader.where}, ${n} table${n === 1 ? "" : "s"}${at})`;
  }

  /** Row counts and time of the current snapshot. */
  get snapshot(): SnapshotStats | undefined {
    return this.stats;
  }

  /** Read Redis again into a new snapshot file and switch to it. */
  async refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      const file = path.join(this.dir, `snapshot-${++this.seq}.db`);
      try {
        const stats = await buildSnapshot(this.reader, this.mapping, file);
        const next = new SqliteDataSource(file);
        const old = this.current;
        this.current = next;
        this.stats = stats;
        if (old) await old.close().catch(() => undefined);
        for (let i = 1; i < this.seq; i++) rmSync(path.join(this.dir, `snapshot-${i}.db`), { force: true });
      } catch (err) {
        rmSync(file, { force: true });
        throw err;
      }
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** The snapshot to query, read again first when it is older than refreshSeconds. */
  private async db(): Promise<SqliteDataSource> {
    const ageMs = this.stats ? Date.now() - this.stats.builtAt.getTime() : Infinity;
    if (!this.current || ageMs >= this.mapping.refreshSeconds * 1000) await this.refresh();
    if (!this.current) throw new DataSourceError("DB_ERROR", "The Redis snapshot is not available.");
    return this.current;
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    return (await this.db()).lookup(sql, params);
  }

  async listTables(): Promise<string[]> {
    return (await this.db()).listTables();
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    return (await this.db()).describeTable(table);
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    return (await this.db()).sampleValues(table, column, limit);
  }

  async compile(sql: string): Promise<CompileResult> {
    return (await this.db()).compile(sql);
  }

  async execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    return (await this.db()).execute(sql, options);
  }

  async ping(): Promise<void> {
    await this.reader.send("PING");
  }

  async close(): Promise<void> {
    await this.refreshing?.catch(() => undefined);
    await this.current?.close().catch(() => undefined);
    await this.reader.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
