/**
 * Snowflake data source.
 *
 * Safety: every query runs in a transaction that is rolled back, with STATEMENT_TIMEOUT_IN_SECONDS set for the
 * session and a client-side cancel at the same limit; rows are streamed and at most maxRows + 1 are read.
 * Snowflake has no read-only session, so the role must only have USAGE and SELECT (see docs); the SQL guard
 * refuses anything but a single SELECT before it gets here.
 *
 * Identifiers: unquoted names are upper case in Snowflake, like the vocabulary.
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

export interface SnowflakeOptions {
  /** snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA?warehouse=WH&role=ROLE (or privateKeyPath= for key pairs) */
  url: string;
  /** Schema that holds the tables (overrides the URL's). */
  schema?: string;
  poolMax?: number;
}

export interface SnowflakeSettings {
  account: string;
  username: string;
  password?: string;
  privateKeyPath?: string;
  authenticator?: string;
  database: string;
  schema: string;
  warehouse?: string;
  role?: string;
}

export function parseSnowflakeUrl(url: string, schema?: string): SnowflakeSettings {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DataSourceError("DB_ERROR", "DATABASE_URL is not a valid snowflake:// URL.");
  }
  if (u.protocol !== "snowflake:")
    throw new DataSourceError(
      "DB_ERROR",
      "DATABASE_URL must look like snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA.",
    );
  const [database = "", urlSchema = ""] = u.pathname.replace(/^\//, "").split("/").map(decodeURIComponent);
  const s = schema ?? urlSchema;
  if (!database || !s)
    throw new DataSourceError(
      "DB_ERROR",
      "Name the database and schema: snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA.",
    );
  if (!u.username) throw new DataSourceError("DB_ERROR", "Put the Snowflake user in the URL.");
  const q = u.searchParams;
  return {
    account: decodeURIComponent(u.hostname),
    username: decodeURIComponent(u.username),
    password: u.password ? decodeURIComponent(u.password) : undefined,
    privateKeyPath: q.get("privateKeyPath") ?? undefined,
    authenticator: q.get("authenticator") ?? undefined,
    database: assertIdentifier(database.toUpperCase()),
    schema: assertIdentifier(s.toUpperCase()),
    warehouse: q.get("warehouse") ?? undefined,
    role: q.get("role") ?? undefined,
  };
}

// The parts of snowflake-sdk the adapter uses (tests pass a fake with the same shape).
export interface SfColumn {
  getName(): string;
  getType(): string;
}
export interface SfStatement {
  getColumns(): SfColumn[] | undefined;
  getNumRows(): number;
  cancel(cb?: (err?: Error) => void): void;
  streamRows(opts?: { start?: number; end?: number }): NodeJS.ReadableStream;
}
export interface SfConnection {
  execute(opts: {
    sqlText: string;
    binds?: unknown[];
    streamResult?: boolean;
    describeOnly?: boolean;
    fetchAsString?: string[];
    complete: (
      err: (Error & { code?: unknown; sqlState?: string }) | undefined,
      stmt: SfStatement,
      rows?: unknown[],
    ) => void;
  }): SfStatement;
}
export interface SfPool {
  use<T>(fn: (conn: SfConnection) => Promise<T>): Promise<T>;
  drain(): Promise<void>;
  clear(): Promise<void>;
}

type Row = Record<string, unknown>;

/** Run one statement and wait for it to finish (rows are read separately when streaming). */
function exec(
  conn: SfConnection,
  sqlText: string,
  extra: { binds?: unknown[]; streamResult?: boolean; describeOnly?: boolean } = {},
  onStatement?: (s: SfStatement) => void,
): Promise<{ stmt: SfStatement; rows: Row[] }> {
  return new Promise((resolve, reject) => {
    const stmt = conn.execute({
      sqlText,
      ...extra,
      fetchAsString: ["Date"],
      complete: (err, s, rows) => (err ? reject(err) : resolve({ stmt: s, rows: (rows ?? []) as Row[] })),
    });
    onStatement?.(stmt);
  });
}

function readRows(stmt: SfStatement, max: number): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const rows: Row[] = [];
    const total = stmt.getNumRows();
    if (total === 0) return resolve(rows);
    stmt
      .streamRows({ start: 0, end: Math.min(total, max) - 1 })
      .on("data", (r: Row) => rows.push(r))
      .on("error", reject)
      .on("end", () => resolve(rows));
  });
}

/** Snowflake values as JSON-friendly values. */
export function normaliseValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return "[binary]";
  if (v instanceof Date) return v.toISOString();
  return v;
}

const upper = (r: Row): Row =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toUpperCase(), normaliseValue(v)]));

export class SnowflakeDataSource implements DataSource {
  readonly dialect = "snowflake" as const;
  readonly description: string;

  constructor(
    private readonly pool: SfPool,
    readonly settings: SnowflakeSettings,
  ) {
    this.description = `Snowflake (${settings.account}, ${settings.database}.${settings.schema})`;
  }

  get baseQualifier(): string {
    return this.settings.schema;
  }

  static async connect(opts: SnowflakeOptions): Promise<SnowflakeDataSource> {
    const s = parseSnowflakeUrl(opts.url, opts.schema);
    let sdk: {
      createPool(o: Record<string, unknown>, p: Record<string, unknown>): SfPool;
      configure(o: Record<string, unknown>): void;
    };
    try {
      const mod = (await import("snowflake-sdk")) as unknown as { default?: typeof sdk } & typeof sdk;
      sdk = mod.default ?? mod;
    } catch {
      throw new DataSourceError("DB_ERROR", 'The "snowflake-sdk" package is not installed.');
    }
    sdk.configure({ logLevel: "ERROR" });
    const pool = sdk.createPool(
      {
        account: s.account,
        username: s.username,
        ...(s.password ? { password: s.password } : {}),
        ...(s.privateKeyPath ? { authenticator: "SNOWFLAKE_JWT", privateKeyPath: s.privateKeyPath } : {}),
        ...(s.authenticator ? { authenticator: s.authenticator } : {}),
        database: s.database,
        schema: s.schema,
        warehouse: s.warehouse,
        role: s.role,
        application: "asksafe",
        clientSessionKeepAlive: false,
      },
      { max: opts.poolMax ?? 4, min: 0, evictionRunIntervalMillis: 30_000, idleTimeoutMillis: 60_000 },
    );
    const ds = new SnowflakeDataSource(pool, s);
    try {
      await ds.ping();
    } catch (err) {
      await pool
        .drain()
        .then(() => pool.clear())
        .catch(() => undefined);
      throw new DataSourceError("DB_ERROR", `Could not connect to Snowflake: ${(err as Error).message}`);
    }
    return ds;
  }

  /** Session settings every statement relies on: plain date text, a tag for auditing. */
  private async prepare(conn: SfConnection, timeoutMs: number): Promise<void> {
    await exec(
      conn,
      `ALTER SESSION SET DATE_OUTPUT_FORMAT = 'YYYY-MM-DD', TIMESTAMP_OUTPUT_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM', ` +
        `QUERY_TAG = 'asksafe', STATEMENT_TIMEOUT_IN_SECONDS = ${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
    );
  }

  /** Engine-owned catalogue SQL. */
  private meta(sql: string, binds: unknown[] = []): Promise<Row[]> {
    return this.pool.use(async (conn) => {
      await this.prepare(conn, 30_000);
      const { rows } = await exec(conn, sql, { binds });
      return rows;
    });
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const binds: string[] = [];
    const text = sql.replace(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      if (!(name in params)) throw new DataSourceError("SQL_INVALID", `Missing parameter :${name}`);
      binds.push(params[name]!);
      return "?";
    });
    return (await this.meta(text, binds)).slice(0, 10_000).map(upper);
  }

  async listTables(): Promise<string[]> {
    const rows = await this.meta(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW') ORDER BY 1`,
      [this.settings.schema],
    );
    return rows.map((r) => String(r.TABLE_NAME));
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    const t = assertIdentifier(table.toUpperCase());
    const cols = await this.meta(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, NUMERIC_PRECISION, NUMERIC_SCALE FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [this.settings.schema, t],
    );
    if (cols.length === 0) return undefined;
    const q = `"${this.settings.database}"."${this.settings.schema}"."${t}"`;
    const pks = await this.meta(`SHOW PRIMARY KEYS IN TABLE ${q}`).catch(() => [] as Row[]);
    const fks = await this.meta(`SHOW IMPORTED KEYS IN TABLE ${q}`).catch(() => [] as Row[]);
    const pkSet = new Set(pks.map((p) => String(p.column_name ?? p.COLUMN_NAME)));
    return {
      name: t,
      columns: cols.map((c) => ({
        name: String(c.COLUMN_NAME),
        dbType:
          c.DATA_TYPE === "NUMBER" && c.NUMERIC_PRECISION != null
            ? `NUMBER(${c.NUMERIC_PRECISION},${c.NUMERIC_SCALE ?? 0})`
            : String(c.DATA_TYPE),
        nullable: c.IS_NULLABLE === "YES",
        isPrimaryKey: pkSet.has(String(c.COLUMN_NAME)),
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: t,
        fromColumn: String(f.fk_column_name ?? ""),
        toTable: String(f.pk_table_name ?? ""),
        toColumn: String(f.pk_column_name ?? ""),
      })),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    const t = assertIdentifier(table.toUpperCase());
    const c = assertIdentifier(column.toUpperCase());
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await this.meta(
      `SELECT DISTINCT "${c}" AS V FROM "${this.settings.schema}"."${t}" WHERE "${c}" IS NOT NULL ORDER BY 1 LIMIT ${n}`,
    );
    return rows.map((r) => normaliseValue(r.V));
  }

  async compile(sql: string): Promise<CompileResult> {
    // describeOnly compiles the statement and resolves every object without running it.
    try {
      await this.pool.use(async (conn) => {
        await this.prepare(conn, 30_000);
        await exec(conn, sql, { describeOnly: true });
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
    const started = Date.now();
    return this.pool.use(async (conn) => {
      await this.prepare(conn, options.timeoutMs);
      let stmt: SfStatement | undefined;
      let cancelled = false;
      let timedOut = false;
      const stop = () => stmt?.cancel(() => undefined);
      const onAbort = () => {
        cancelled = true;
        stop();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs + 1000);
      await exec(conn, "BEGIN");
      try {
        const done = await exec(conn, sql, { streamResult: true }, (s) => (stmt = s));
        const rows = await readRows(done.stmt, options.maxRows + 1);
        if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
        const truncated = rows.length > options.maxRows || done.stmt.getNumRows() > options.maxRows;
        const kept = rows.slice(0, options.maxRows).map(upper);
        const columns =
          done.stmt.getColumns()?.map((c) => c.getName().toUpperCase()) ?? Object.keys(kept[0] ?? {});
        return { columns, rows: kept, rowCount: kept.length, truncated, elapsedMs: Date.now() - started };
      } catch (err) {
        if (err instanceof DataSourceError) throw err;
        const e = err as Error & { sqlState?: string };
        if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
        if (timedOut || /statement or warehouse timeout/i.test(e.message))
          throw new DataSourceError(
            "QUERY_TIMEOUT",
            `Query exceeded ${options.timeoutMs} ms and was stopped.`,
          );
        if (e.sqlState && /^(42|22|21|0A)/.test(e.sqlState))
          throw new DataSourceError("SQL_INVALID", e.message);
        throw new DataSourceError("DB_ERROR", e.message);
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        await exec(conn, "ROLLBACK").catch(() => undefined);
      }
    });
  }

  async ping(): Promise<void> {
    await this.meta("SELECT 1 AS OK");
  }

  async close(): Promise<void> {
    await this.pool.drain().catch(() => undefined);
    await this.pool.clear().catch(() => undefined);
  }
}
