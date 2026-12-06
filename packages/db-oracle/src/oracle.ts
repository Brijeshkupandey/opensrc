/**
 * Oracle data source using node-oracledb in Thin mode (no Oracle Instant Client needed).
 *
 * Safety: every execution runs inside `SET TRANSACTION READ ONLY`, with `callTimeout` and
 * `connection.break()` for cancellation. The connecting account itself must be read-only.
 */
import {
  assertIdentifier,
  DataSourceError,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "@asksafe/core";

// Minimal structural types so the package compiles without @types/oracledb.
interface OraResult {
  rows?: Record<string, unknown>[];
  metaData?: { name: string }[];
}
interface OraConnection {
  callTimeout: number;
  execute(sql: string, binds?: unknown, options?: Record<string, unknown>): Promise<OraResult>;
  break(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}
interface OraPool {
  getConnection(): Promise<OraConnection>;
  close(drainTime?: number): Promise<void>;
}
interface OracleDbModule {
  OUT_FORMAT_OBJECT: number;
  createPool(options: Record<string, unknown>): Promise<OraPool>;
  fetchAsString: unknown[];
  CLOB: unknown;
}

export interface OracleOptions {
  user: string;
  password: string;
  connectString: string;
  /** Owner of the business tables. Defaults to the connecting user. */
  schema?: string;
  poolMax: number;
}

export class OracleDataSource implements DataSource {
  readonly dialect = "oracle" as const;
  readonly description: string;
  private constructor(
    private readonly db: OracleDbModule,
    private readonly pool: OraPool,
    private readonly owner: string,
  ) {
    this.description = `Oracle (schema ${owner})`;
  }

  get baseQualifier(): string {
    return this.owner;
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const rows = await this.metaQuery<Record<string, unknown>>(sql, params);
    return rows.slice(0, 10_000);
  }

  static async connect(opts: OracleOptions): Promise<OracleDataSource> {
    let mod: OracleDbModule;
    try {
      const imported = (await import("oracledb")) as unknown as { default?: OracleDbModule } & OracleDbModule;
      mod = imported.default ?? imported;
    } catch {
      throw new DataSourceError("DB_ERROR", 'The "oracledb" package is not installed. Run "pnpm install".');
    }
    mod.fetchAsString = [mod.CLOB];
    const owner = assertIdentifier((opts.schema ?? opts.user).toUpperCase());
    try {
      const pool = await mod.createPool({
        user: opts.user,
        password: opts.password,
        connectString: opts.connectString,
        poolMin: 0,
        poolMax: opts.poolMax,
        poolTimeout: 60,
        // Resolve unqualified table names against the business schema.
        sessionCallback: (conn: OraConnection, _tag: string, done: (err?: Error) => void) => {
          conn.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${owner}`).then(
            () => done(),
            (err: Error) => done(err),
          );
        },
      });
      return new OracleDataSource(mod, pool, owner);
    } catch (err) {
      throw new DataSourceError("DB_ERROR", `Could not connect to Oracle: ${(err as Error).message}`);
    }
  }

  private async withConnection<T>(fn: (c: OraConnection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      return await fn(conn);
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  private async metaQuery<T extends Record<string, unknown>>(
    sql: string,
    binds: Record<string, unknown>,
  ): Promise<T[]> {
    return this.withConnection(async (c) => {
      const r = await c.execute(sql, binds, { outFormat: this.db.OUT_FORMAT_OBJECT });
      return (r.rows ?? []) as T[];
    });
  }

  async listTables(): Promise<string[]> {
    const rows = await this.metaQuery<{ NAME: string }>(
      `SELECT table_name AS name FROM all_tables WHERE owner = :owner
       UNION SELECT view_name FROM all_views WHERE owner = :owner ORDER BY 1`,
      { owner: this.owner },
    );
    return rows.map((r) => r.NAME);
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    const name = assertIdentifier(table.toUpperCase());
    const cols = await this.metaQuery<{
      COLUMN_NAME: string;
      DATA_TYPE: string;
      NULLABLE: string;
      DATA_PRECISION: number | null;
      DATA_SCALE: number | null;
    }>(
      `SELECT column_name, data_type, nullable, data_precision, data_scale
         FROM all_tab_columns WHERE owner = :owner AND table_name = :t ORDER BY column_id`,
      { owner: this.owner, t: name },
    );
    if (cols.length === 0) return undefined;
    const pks = await this.metaQuery<{ COLUMN_NAME: string }>(
      `SELECT cc.column_name FROM all_constraints c
         JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
        WHERE c.owner = :owner AND c.table_name = :t AND c.constraint_type = 'P'`,
      { owner: this.owner, t: name },
    );
    const fks = await this.metaQuery<{ FROM_COL: string; TO_TABLE: string; TO_COL: string }>(
      `SELECT a.column_name AS from_col, cr.table_name AS to_table, b.column_name AS to_col
         FROM all_constraints c
         JOIN all_cons_columns a ON a.owner = c.owner AND a.constraint_name = c.constraint_name
         JOIN all_constraints cr ON cr.owner = c.r_owner AND cr.constraint_name = c.r_constraint_name
         JOIN all_cons_columns b ON b.owner = cr.owner AND b.constraint_name = cr.constraint_name AND b.position = a.position
        WHERE c.owner = :owner AND c.table_name = :t AND c.constraint_type = 'R'`,
      { owner: this.owner, t: name },
    );
    const pkSet = new Set(pks.map((p) => p.COLUMN_NAME));
    return {
      name,
      columns: cols.map((c) => ({
        name: c.COLUMN_NAME,
        dbType:
          c.DATA_PRECISION != null ? `${c.DATA_TYPE}(${c.DATA_PRECISION},${c.DATA_SCALE ?? 0})` : c.DATA_TYPE,
        nullable: c.NULLABLE === "Y",
        isPrimaryKey: pkSet.has(c.COLUMN_NAME),
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: name,
        fromColumn: f.FROM_COL,
        toTable: f.TO_TABLE,
        toColumn: f.TO_COL,
      })),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    const t = assertIdentifier(table.toUpperCase());
    const c = assertIdentifier(column.toUpperCase());
    const rows = await this.metaQuery<{ V: unknown }>(
      `SELECT DISTINCT "${c}" AS v FROM "${this.owner}"."${t}" WHERE "${c}" IS NOT NULL ORDER BY 1 FETCH FIRST :n ROWS ONLY`,
      { n: limit },
    );
    return rows.map((r) => r.V);
  }

  async compile(sql: string): Promise<CompileResult> {
    // Wrapping with WHERE 1 = 0 makes Oracle parse and resolve all objects while returning no rows.
    try {
      await this.withConnection(async (c) => {
        c.callTimeout = 15_000;
        await c.execute(`SELECT * FROM (${sql}) WHERE 1 = 0`, [], { outFormat: this.db.OUT_FORMAT_OBJECT });
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
    const started = Date.now();
    const conn = await this.pool.getConnection();
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void conn.break().catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      conn.callTimeout = options.timeoutMs;
      await conn.execute("SET TRANSACTION READ ONLY");
      const r = await conn.execute(sql, [], {
        outFormat: this.db.OUT_FORMAT_OBJECT,
        maxRows: options.maxRows + 1,
      });
      const all = r.rows ?? [];
      const truncated = all.length > options.maxRows;
      const rows = truncated ? all.slice(0, options.maxRows) : all;
      return {
        columns: (r.metaData ?? []).map((m) => m.name),
        rows: rows.map(normaliseRow),
        rowCount: rows.length,
        truncated,
        elapsedMs: Date.now() - started,
      };
    } catch (err) {
      const msg = (err as Error).message;
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (/DPI-1067|NJS-123|call timeout/i.test(msg)) {
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      }
      if (/^ORA-(009|0090|00942|00904|00918|00923|00933|00936|00937|00979|01722|01858|01861)/.test(msg)) {
        throw new DataSourceError("SQL_INVALID", msg);
      }
      throw new DataSourceError("DB_ERROR", msg);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      await conn.rollback().catch(() => undefined);
      await conn.close().catch(() => undefined);
    }
  }

  async ping(): Promise<void> {
    await this.withConnection((c) => c.execute("SELECT 1 FROM dual"));
  }

  async close(): Promise<void> {
    await this.pool.close(5);
  }
}

/** Convert Oracle driver values (Date objects) to JSON-friendly values. */
function normaliseRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date) {
      const isMidnight = v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0;
      out[k] = isMidnight ? v.toISOString().slice(0, 10) : v.toISOString();
    } else {
      out[k] = v;
    }
  }
  return out;
}
