/**
 * MySQL / MariaDB data source.
 *
 * Safety: every session runs in ANSI SQL mode with NO_BACKSLASH_ESCAPES (strings and "quoted identifiers" are read
 * exactly as the SQL guard reads them), every statement runs inside `START TRANSACTION READ ONLY` with a server
 * time limit, rows are streamed and reading stops after maxRows + 1, cancellation uses `KILL QUERY`, and the
 * transaction is always rolled back. The connecting account should itself only have SELECT (see docs).
 *
 * Identifiers: table names are case-sensitive on most servers, so they are reported exactly as stored (the
 * vocabulary must spell them the same way; the SQL guard enforces it). Column names are case-insensitive, so
 * lower-case column names and result columns are reported in upper case, like the PostgreSQL adapter.
 */
import mysql from "mysql2/promise";
import type { FieldPacket, Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import {
  assertIdentifier,
  DataSourceError,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "@asksafe/core";

export interface MysqlOptions {
  /** Connection URL, e.g. mysql://reader:secret@db.example.com:3306/sales */
  url: string;
  /** Database (schema) that holds the tables. Defaults to the database in the URL. */
  database?: string;
  poolMax?: number;
}

/** Report unquoted (lower-case) names in upper case, like the vocabulary uses. */
export const displayName = (n: string): string => (n === n.toLowerCase() ? n.toUpperCase() : n);

const SESSION_SQL_MODE = "ANSI,NO_BACKSLASH_ESCAPES";
/** Error numbers: query time limit (MySQL 3024, MariaDB 1969), interrupted (1317), read-only transaction (1792). */
const ER = { TIMEOUT: [3024, 1969], INTERRUPTED: 1317, READ_ONLY: 1792 } as const;
const SQL_STATE_INVALID = /^(42|22|21|0A)/;

interface CoreQuery {
  on(event: "fields", cb: (f: FieldPacket[]) => void): CoreQuery;
  on(event: "result", cb: (row: Record<string, unknown>) => void): CoreQuery;
  on(event: "error", cb: (e: Error) => void): CoreQuery;
  on(event: "end", cb: () => void): CoreQuery;
}
interface CoreConnection {
  query(sql: string): CoreQuery;
}

export class MysqlDataSource implements DataSource {
  readonly dialect = "mysql" as const;
  readonly description: string;
  private timeLimitVar: "max_execution_time" | "max_statement_time" = "max_execution_time";

  private constructor(
    private readonly pool: Pool,
    private readonly database: string,
    host: string,
    flavour: string,
  ) {
    this.description = `${flavour} (${host}, database ${database})`;
  }

  get baseQualifier(): string {
    return this.database;
  }

  static async connect(opts: MysqlOptions): Promise<MysqlDataSource> {
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new DataSourceError("DB_ERROR", "DATABASE_URL is not a valid mysql:// URL.");
    }
    if (!/^(mysql|mariadb):$/.test(parsed.protocol))
      throw new DataSourceError("DB_ERROR", "DATABASE_URL must start with mysql:// or mariadb://.");
    const database = opts.database ?? decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    if (!database)
      throw new DataSourceError("DB_ERROR", "Name the database in the URL (mysql://user:pw@host:3306/db).");
    assertIdentifier(database);
    parsed.protocol = "mysql:";
    const pool = mysql.createPool({
      uri: parsed.toString(),
      database,
      connectionLimit: opts.poolMax ?? 4,
      maxIdle: 2,
      idleTimeout: 30_000,
      dateStrings: true,
      decimalNumbers: true,
      supportBigNumbers: true,
      bigNumberStrings: false,
      multipleStatements: false,
      connectAttributes: { program_name: "asksafe" },
    });
    pool.on("connection", (conn) => {
      // The callback connection: runs before the connection is handed out.
      (conn as unknown as { query(sql: string, cb: () => void): void }).query(
        `SET SESSION sql_mode = '${SESSION_SQL_MODE}'`,
        () => undefined,
      );
    });
    try {
      const [rows] = await pool.query<RowDataPacket[]>("SELECT VERSION() AS v");
      const version = String(rows[0]?.v ?? "");
      const ds = new MysqlDataSource(
        pool,
        database,
        parsed.host,
        /mariadb/i.test(version) ? "MariaDB" : "MySQL",
      );
      if (/mariadb/i.test(version)) ds.timeLimitVar = "max_statement_time";
      return ds;
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw new DataSourceError("DB_ERROR", `Could not connect to MySQL: ${(err as Error).message}`);
    }
  }

  /** A connection with the session settings applied (again, so they never depend on event timing). */
  private async open(): Promise<PoolConnection> {
    const conn = await this.pool.getConnection();
    try {
      await conn.query(`SET SESSION sql_mode = '${SESSION_SQL_MODE}'`);
      return conn;
    } catch (err) {
      conn.destroy();
      throw err;
    }
  }

  private async setTimeLimit(conn: PoolConnection, ms: number): Promise<void> {
    const v = Math.max(1, Math.floor(ms));
    if (this.timeLimitVar === "max_execution_time") await conn.query(`SET SESSION max_execution_time = ${v}`);
    else await conn.query(`SET SESSION max_statement_time = ${(v / 1000).toFixed(3)}`);
  }

  /** Run engine-owned catalogue SQL in a read-only transaction. */
  private async metaQuery<T extends Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const conn = await this.open();
    try {
      await this.setTimeLimit(conn, 30_000);
      await conn.query("START TRANSACTION READ ONLY");
      const [rows] = await conn.query<RowDataPacket[]>(sql, values);
      return rows as unknown as T[];
    } finally {
      await conn.query("ROLLBACK").catch(() => undefined);
      conn.release();
    }
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const values: string[] = [];
    const text = sql.replace(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      if (!(name in params)) throw new DataSourceError("SQL_INVALID", `Missing parameter :${name}`);
      values.push(params[name]!);
      return "?";
    });
    const rows = await this.metaQuery<Record<string, unknown>>(text, values);
    return rows.slice(0, 10_000).map(upperKeys);
  }

  async listTables(): Promise<string[]> {
    const rows = await this.metaQuery<{ name: string }>(
      `SELECT TABLE_NAME AS name FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW') ORDER BY 1`,
      [this.database],
    );
    return rows.map((r) => r.name);
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    assertIdentifier(table);
    const actual = await this.actualTableName(table);
    if (!actual) return undefined;
    const cols = await this.metaQuery<{ name: string; type: string; nullable: string; ckey: string }>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS ckey
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [this.database, actual],
    );
    const fks = await this.metaQuery<{ from_col: string; to_table: string; to_col: string }>(
      `SELECT COLUMN_NAME AS from_col, REFERENCED_TABLE_NAME AS to_table, REFERENCED_COLUMN_NAME AS to_col
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
      [this.database, actual],
    );
    const name = actual;
    return {
      name,
      columns: cols.map((c) => ({
        name: displayName(c.name),
        dbType: String(c.type).toUpperCase(),
        nullable: c.nullable === "YES",
        isPrimaryKey: c.ckey === "PRI",
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: name,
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
      `SELECT DISTINCT "${c}" AS v FROM "${this.database}"."${t}" WHERE "${c}" IS NOT NULL ORDER BY 1 LIMIT ${n}`,
    );
    return rows.map((r) => r.v);
  }

  /** The stored spelling of a table name (exact match first, then case-insensitive). */
  private async actualTableName(table: string): Promise<string | undefined> {
    const found = await this.metaQuery<{ name: string }>(
      `SELECT TABLE_NAME AS name FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND LOWER(TABLE_NAME) = LOWER(?) ORDER BY (TABLE_NAME = ?) DESC LIMIT 1`,
      [this.database, table, table],
    );
    return found[0]?.name;
  }

  async compile(sql: string): Promise<CompileResult> {
    try {
      await this.metaQuery(`EXPLAIN ${sql}`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
    const started = Date.now();
    const conn = await this.open();
    const threadId = conn.threadId;
    let cancelled = false;
    let timedOut = false;
    let broken = false;
    const kill = () => {
      void this.pool.query(`KILL QUERY ${Number(threadId)}`).catch(() => undefined);
    };
    const onAbort = () => {
      cancelled = true;
      kill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // The server limit only covers SELECT, and an interrupted SLEEP() returns normally, so the client also
    // enforces the limit: past it the query is killed and the result is reported as a timeout.
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    try {
      await this.setTimeLimit(conn, options.timeoutMs);
      await conn.query("START TRANSACTION READ ONLY");
      const core = (conn as unknown as { connection: CoreConnection }).connection;
      const queryStart = Date.now();
      const { rows, fields, truncated } = await new Promise<{
        rows: Record<string, unknown>[];
        fields: FieldPacket[];
        truncated: boolean;
      }>((resolve, reject) => {
        const rows: Record<string, unknown>[] = [];
        let fields: FieldPacket[] = [];
        let settled = false;
        core
          .query(sql)
          .on("fields", (f) => {
            fields = f ?? [];
          })
          .on("result", (row) => {
            if (settled) return;
            rows.push(row);
            if (rows.length > options.maxRows) {
              // Enough rows: stop reading. The connection is discarded and the query killed.
              settled = true;
              broken = true;
              kill();
              resolve({ rows: rows.slice(0, options.maxRows), fields, truncated: true });
            }
          })
          .on("error", (e) => {
            if (!settled) {
              settled = true;
              reject(e);
            }
          })
          .on("end", () => {
            if (!settled) {
              settled = true;
              resolve({ rows, fields, truncated: false });
            }
          });
      });
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      // The server stops SLEEP() and similar at the limit without an error.
      if (timedOut || Date.now() - queryStart >= options.timeoutMs)
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      const out = rows.map(upperKeys);
      const columns = fields.length ? fields.map((f) => displayName(f.name)) : Object.keys(out[0] ?? {});
      return { columns, rows: out, rowCount: out.length, truncated, elapsedMs: Date.now() - started };
    } catch (err) {
      if (err instanceof DataSourceError) throw err;
      const e = err as Error & { errno?: number; sqlState?: string };
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (
        (ER.TIMEOUT as readonly number[]).includes(e.errno ?? 0) ||
        (timedOut && e.errno === ER.INTERRUPTED)
      )
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      if (e.errno === ER.READ_ONLY)
        throw new DataSourceError("SQL_INVALID", "Only read-only queries are allowed.");
      if (e.sqlState && SQL_STATE_INVALID.test(e.sqlState))
        throw new DataSourceError("SQL_INVALID", e.message);
      throw new DataSourceError("DB_ERROR", e.message);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (broken) conn.destroy();
      else {
        await conn.query("ROLLBACK").catch(() => undefined);
        conn.release();
      }
    }
  }

  async ping(): Promise<void> {
    await this.metaQuery("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function upperKeys(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[displayName(k)] = v;
  return out;
}
