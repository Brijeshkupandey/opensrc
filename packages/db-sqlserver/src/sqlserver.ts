/**
 * Microsoft SQL Server / Azure SQL data source.
 *
 * Safety: every statement runs inside a transaction that is always rolled back, with a time limit enforced by
 * cancelling the request, rows are streamed (reading stops after maxRows + 1), and sessions use
 * QUOTED_IDENTIFIER ON so "double quotes" are identifiers, exactly as the SQL guard reads them. SQL Server has
 * no read-only transaction mode, so the connecting login must itself only have SELECT (db_datareader or
 * explicit GRANT SELECT on the schema); see docs/databases.md.
 *
 * Identifiers: table names are reported exactly as stored (the SQL guard requires the same spelling, which
 * matters for case-sensitive collations). Lower-case column names are reported in upper case, like the other
 * adapters.
 */
import sql from "mssql";
import {
  assertIdentifier,
  DataSourceError,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "@asksafe/core";

export interface SqlServerOptions {
  /**
   * sqlserver://user:password@host:1433/database?encrypt=true&trustServerCertificate=false
   * or an ADO connection string: Server=host,1433;Database=db;User Id=u;Password=p;Encrypt=true
   */
  url: string;
  /** Schema that holds the tables (default dbo). */
  schema?: string;
  poolMax?: number;
}

/** Report unquoted (lower-case) column names in upper case, like the vocabulary uses. */
export const displayName = (n: string): string => (n === n.toLowerCase() ? n.toUpperCase() : n);

/** Build an mssql configuration from a sqlserver:// URL or an ADO connection string. */
export function parseConnection(url: string, poolMax = 4): sql.config | string {
  if (!/^(sqlserver|mssql):\/\//i.test(url)) {
    if (!/server\s*=|data source\s*=/i.test(url))
      throw new DataSourceError(
        "DB_ERROR",
        "DATABASE_URL must be sqlserver://user:password@host:1433/database or an ADO connection string.",
      );
    return url;
  }
  const u = new URL(url.replace(/^mssql:/i, "sqlserver:"));
  const q = u.searchParams;
  const bool = (name: string, d: boolean) => {
    const v = q.get(name);
    return v === null ? d : /^(1|true|yes)$/i.test(v);
  };
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database)
    throw new DataSourceError("DB_ERROR", "Name the database in the URL (sqlserver://user:pw@host:1433/db).");
  return {
    server: u.hostname,
    port: u.port ? Number(u.port) : 1433,
    database,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    pool: { max: poolMax, min: 0, idleTimeoutMillis: 30_000 },
    requestTimeout: 0, // the adapter enforces its own limit by cancelling
    options: {
      encrypt: bool("encrypt", true),
      trustServerCertificate: bool("trustServerCertificate", false),
      appName: "asksafe",
      useUTC: true,
      ...(q.get("instanceName") ? { instanceName: q.get("instanceName")! } : {}),
    },
  };
}

/** SQL Server error numbers that mean "the SQL is wrong", not "the database is unavailable". */
const INVALID_SQL_SEVERITY = new Set([15, 16]);

interface ColumnMeta {
  name: string;
  type?: unknown;
}

export class SqlServerDataSource implements DataSource {
  readonly dialect = "sqlserver" as const;
  readonly description: string;

  private constructor(
    private readonly pool: sql.ConnectionPool,
    private readonly schema: string,
    where: string,
  ) {
    this.description = `SQL Server (${where}, schema ${schema})`;
  }

  get baseQualifier(): string {
    return this.schema;
  }

  static async connect(opts: SqlServerOptions): Promise<SqlServerDataSource> {
    const schema = assertIdentifier(opts.schema ?? "dbo");
    const config = parseConnection(opts.url, opts.poolMax ?? 4);
    const pool = new sql.ConnectionPool(config as sql.config);
    pool.on("error", () => undefined); // idle connection errors must not crash the host
    try {
      await pool.connect();
      const r = await pool
        .request()
        .query<{ db: string; host: string; def: string; usr: string }>(
          "SELECT DB_NAME() AS db, @@SERVERNAME AS host, SCHEMA_NAME() AS def, USER_NAME() AS usr",
        );
      const row = r.recordset[0];
      // Queries name tables without a schema, which SQL Server resolves through the user's default schema.
      if (row && row.def.toLowerCase() !== schema.toLowerCase())
        throw new DataSourceError(
          "DB_ERROR",
          `The tables are in schema "${schema}" but user "${row.usr}" resolves names in "${row.def}". ` +
            `Run: ALTER USER "${row.usr}" WITH DEFAULT_SCHEMA = "${schema}"`,
        );
      return new SqlServerDataSource(pool, schema, `${row?.host ?? "server"}/${row?.db ?? "?"}`);
    } catch (err) {
      await pool.close().catch(() => undefined);
      if (err instanceof DataSourceError) throw err;
      throw new DataSourceError("DB_ERROR", `Could not connect to SQL Server: ${(err as Error).message}`);
    }
  }

  /** Run engine-owned SQL inside a transaction that is rolled back. */
  private async metaQuery<T extends Record<string, unknown>>(
    text: string,
    inputs: Record<string, string | number> = {},
  ): Promise<T[]> {
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      const req = new sql.Request(tx);
      for (const [k, v] of Object.entries(inputs))
        req.input(k, typeof v === "number" ? sql.Int : sql.NVarChar(sql.MAX), v);
      const r = await req.query<T>(text);
      return r.recordset ?? [];
    } finally {
      await rollbackWhenIdle(tx);
    }
  }

  async lookup(text: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const inputs: Record<string, string> = {};
    const converted = text.replace(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      if (!(name in params)) throw new DataSourceError("SQL_INVALID", `Missing parameter :${name}`);
      inputs[name] = params[name]!;
      return `@${name}`;
    });
    const rows = await this.metaQuery<Record<string, unknown>>(converted, inputs);
    return rows.slice(0, 10_000).map((r) => normaliseRow(r));
  }

  async listTables(): Promise<string[]> {
    const rows = await this.metaQuery<{ name: string }>(
      `SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @schema AND TABLE_TYPE IN ('BASE TABLE', 'VIEW') ORDER BY TABLE_NAME`,
      { schema: this.schema },
    );
    return rows.map((r) => r.name);
  }

  /** The stored spelling of a table name (exact match first, then case-insensitive). */
  private async actualTableName(table: string): Promise<string | undefined> {
    const rows = await this.metaQuery<{ name: string }>(
      `SELECT TOP 1 TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @schema AND LOWER(TABLE_NAME) = LOWER(@t)
        ORDER BY CASE WHEN TABLE_NAME = @t COLLATE Latin1_General_BIN2 THEN 0 ELSE 1 END`,
      { schema: this.schema, t: table },
    );
    return rows[0]?.name;
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    assertIdentifier(table);
    const actual = await this.actualTableName(table);
    if (!actual) return undefined;
    const cols = await this.metaQuery<{
      name: string;
      type: string;
      len: number | null;
      prec: number | null;
      scale: number | null;
      nullable: string;
    }>(
      `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS len,
              NUMERIC_PRECISION AS prec, NUMERIC_SCALE AS scale, IS_NULLABLE AS nullable
         FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @t
        ORDER BY ORDINAL_POSITION`,
      { schema: this.schema, t: actual },
    );
    const pks = await this.metaQuery<{ name: string }>(
      `SELECT k.COLUMN_NAME AS name
         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS c
         JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
           ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
        WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @t AND c.CONSTRAINT_TYPE = 'PRIMARY KEY'`,
      { schema: this.schema, t: actual },
    );
    const fks = await this.metaQuery<{ from_col: string; to_table: string; to_col: string }>(
      `SELECT pc.name AS from_col, rt.name AS to_table, rc.name AS to_col
         FROM sys.foreign_key_columns fkc
         JOIN sys.tables pt ON pt.object_id = fkc.parent_object_id
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE ps.name = @schema AND pt.name = @t
        ORDER BY fkc.constraint_object_id, fkc.constraint_column_id`,
      { schema: this.schema, t: actual },
    );
    const pkSet = new Set(pks.map((p) => p.name));
    const typeText = (c: (typeof cols)[number]) => {
      const t = c.type.toUpperCase();
      if (["DECIMAL", "NUMERIC"].includes(t)) return `${t}(${c.prec},${c.scale})`;
      if (c.len != null && /CHAR|BINARY/.test(t)) return `${t}(${c.len === -1 ? "MAX" : c.len})`;
      return t;
    };
    return {
      name: actual,
      columns: cols.map((c) => ({
        name: displayName(c.name),
        dbType: typeText(c),
        nullable: c.nullable === "YES",
        isPrimaryKey: pkSet.has(c.name),
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: actual,
        fromColumn: displayName(f.from_col),
        toTable: f.to_table,
        toColumn: displayName(f.to_col),
      })),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    assertIdentifier(table);
    const c = assertIdentifier(column);
    const t = await this.actualTableName(table);
    if (!t) throw new DataSourceError("SQL_INVALID", `Unknown table ${table}`);
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await this.metaQuery<{ v: unknown }>(
      `SELECT DISTINCT TOP ${n} "${c}" AS v FROM "${this.schema}"."${t}" WHERE "${c}" IS NOT NULL ORDER BY 1`,
    );
    return rows.map((r) => normaliseValue(r.v));
  }

  async compile(text: string): Promise<CompileResult> {
    // Resolves every object and column without running the query.
    try {
      await this.metaQuery("EXEC sys.sp_describe_first_result_set @tsql = @q", { q: text });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
    const started = Date.now();
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    const req = new sql.Request(tx);
    req.stream = true;
    let cancelled = false;
    let timedOut = false;
    const onAbort = () => {
      cancelled = true;
      req.cancel();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      req.cancel();
    }, options.timeoutMs);
    try {
      const { rows, columns, truncated } = await new Promise<{
        rows: Record<string, unknown>[];
        columns: ColumnMeta[];
        truncated: boolean;
      }>((resolve, reject) => {
        const rows: Record<string, unknown>[] = [];
        let columns: ColumnMeta[] = [];
        let full = false;
        let settled = false;
        let sets = 0;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({ rows: full ? rows.slice(0, options.maxRows) : rows, columns, truncated: full });
        };
        req.on("recordset", (cols: Record<string, ColumnMeta>) => {
          sets++;
          if (sets === 1) columns = Object.values(cols);
        });
        req.on("row", (row: Record<string, unknown>) => {
          if (full || sets > 1) return;
          rows.push(row);
          if (rows.length > options.maxRows) {
            full = true;
            req.cancel(); // enough rows: stop the server sending more
          }
        });
        req.on("error", (e: Error & { code?: string }) => {
          if (full && !cancelled && !timedOut) return finish(); // our own stop after enough rows
          if (!settled) {
            settled = true;
            reject(e);
          }
        });
        req.on("done", finish);
        req.query(text);
      });
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (timedOut)
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      const out = rows.map((r) => normaliseRow(r, columns));
      const names = columns.length ? columns.map((c) => displayName(c.name)) : Object.keys(out[0] ?? {});
      return { columns: names, rows: out, rowCount: out.length, truncated, elapsedMs: Date.now() - started };
    } catch (err) {
      if (err instanceof DataSourceError) throw err;
      const e = err as Error & { code?: string; number?: number; class?: number; originalError?: Error };
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (timedOut || e.code === "ETIMEOUT")
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      if (e.class !== undefined && INVALID_SQL_SEVERITY.has(e.class))
        throw new DataSourceError("SQL_INVALID", e.message);
      throw new DataSourceError("DB_ERROR", e.message);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      await rollbackWhenIdle(tx);
    }
  }

  async ping(): Promise<void> {
    await this.metaQuery("SELECT 1 AS ok");
  }

  async close(): Promise<void> {
    // Never hang the host on shutdown: a connection the driver failed to release must not block exit.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.pool.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 10_000);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }
}

/**
 * Roll back and return the connection to the pool. After a request is stopped early (row limit, timeout,
 * cancel) the driver may still be finishing it and refuses the rollback ("request in progress"); without a
 * retry the connection would never be released and closing the pool would wait forever.
 */
async function rollbackWhenIdle(tx: sql.Transaction): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await tx.rollback();
      return;
    } catch (err) {
      // EABORT / ENOTBEGUN: the server already rolled back and the driver released the connection.
      if ((err as { code?: string }).code !== "EREQINPROG") return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Dates as ISO text (date only at midnight UTC), BIGINT strings as numbers when exact. */
export function normaliseValue(v: unknown, type?: unknown): unknown {
  if (v instanceof Date) {
    const iso = v.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof v === "string" && type === sql.BigInt && /^-?\d+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  }
  return v;
}

function normaliseRow(row: Record<string, unknown>, columns: ColumnMeta[] = []): Record<string, unknown> {
  const types = new Map(columns.map((c) => [c.name, c.type]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[displayName(k)] = normaliseValue(v, types.get(k));
  return out;
}
