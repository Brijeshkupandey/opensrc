/**
 * PostgreSQL data source.
 *
 * Safety: every statement runs inside `BEGIN READ ONLY` with a `statement_timeout`, rows are read
 * through a cursor (never more than maxRows + 1), cancellation uses `pg_cancel_backend`, and the
 * transaction is always rolled back. The connecting role should itself be read-only (see docs).
 *
 * Identifiers: unquoted SQL is case-insensitive in PostgreSQL and the catalogue stores such names in
 * lower case. Packs use upper-case names (like SQLite and Oracle packs), so lower-case catalogue names
 * and result columns are reported in upper case. Mixed-case (quoted) names are reported unchanged.
 */
import pg from "pg";
import Cursor from "pg-cursor";
import {
  assertIdentifier,
  DataSourceError,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "@asksafe/core";

export interface PostgresOptions {
  /** Connection URL, e.g. postgres://reader:secret@db.example.com:5432/sales?sslmode=require */
  url: string;
  /** Schema that holds the tables (default: the role's current schema, usually "public"). */
  schema?: string;
  poolMax?: number;
}

const OID = { INT8: 20, NUMERIC: 1700, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184 } as const;

/** Type parsers for this pool only (no global changes): dates as ISO text, numbers as JS numbers. */
const typeParsers = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    switch (oid) {
      case OID.INT8:
      case OID.NUMERIC:
        return (v: string) => (v === null ? null : Number(v));
      case OID.DATE:
        return (v: string) => v;
      case OID.TIMESTAMP:
      case OID.TIMESTAMPTZ:
        return (v: string) => v;
      default:
        return pg.types.getTypeParser(oid, format ?? "text");
    }
  },
};

/** Report unquoted (lower-case) names in upper case, like the vocabulary uses. */
export const displayName = (n: string): string => (n === n.toLowerCase() ? n.toUpperCase() : n);

const SQL_STATE_INVALID = /^(42|22|0A|21)/; // syntax / undefined object, data exception, not supported, cardinality

export class PostgresDataSource implements DataSource {
  readonly dialect = "postgres" as const;
  readonly description: string;

  private constructor(
    private readonly pool: pg.Pool,
    private readonly schema: string,
    host: string,
  ) {
    this.description = `PostgreSQL (${host}, schema ${schema})`;
  }

  get baseQualifier(): string {
    return this.schema;
  }

  static async connect(opts: PostgresOptions): Promise<PostgresDataSource> {
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new DataSourceError("DB_ERROR", "DATABASE_URL is not a valid postgres:// URL.");
    }
    if (!/^postgres(ql)?:$/.test(parsed.protocol))
      throw new DataSourceError("DB_ERROR", "DATABASE_URL must start with postgres:// or postgresql://.");
    if (opts.schema) assertIdentifier(opts.schema);
    const pool = new pg.Pool({
      connectionString: opts.url,
      // Unqualified table names in questions resolve to the configured schema (and nothing else).
      ...(opts.schema ? { options: `-c search_path=${opts.schema}` } : {}),
      max: opts.poolMax ?? 4,
      idleTimeoutMillis: 30_000,
      application_name: "asksafe",
      types: typeParsers,
    });
    pool.on("error", () => undefined); // idle client errors must not crash the host
    try {
      const r = await pool.query<{ s: string }>("SELECT current_schema() AS s");
      const schema = opts.schema ?? r.rows[0]?.s ?? "public";
      assertIdentifier(schema);
      return new PostgresDataSource(pool, schema, parsed.host);
    } catch (err) {
      await pool.end().catch(() => undefined);
      if (err instanceof DataSourceError) throw err;
      throw new DataSourceError("DB_ERROR", `Could not connect to PostgreSQL: ${(err as Error).message}`);
    }
  }

  /** Run engine-owned catalogue SQL in a read-only transaction. */
  private async metaQuery<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = 30000");
      const r = await client.query<T>(sql, values);
      return r.rows;
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    // Named parameters (:user_id) become positional ($1); "::" casts are left alone.
    const values: string[] = [];
    const text = sql.replace(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      if (!(name in params)) throw new DataSourceError("SQL_INVALID", `Missing parameter :${name}`);
      values.push(params[name]!);
      return `$${values.length}`;
    });
    const rows = await this.metaQuery<Record<string, unknown>>(text, values);
    return rows.slice(0, 10_000).map(upperKeys);
  }

  async listTables(): Promise<string[]> {
    const rows = await this.metaQuery<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type IN ('BASE TABLE', 'VIEW')
       UNION SELECT matviewname FROM pg_matviews WHERE schemaname = $1
       ORDER BY 1`,
      [this.schema],
    );
    return rows.map((r) => displayName(r.name));
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    assertIdentifier(table);
    const found = await this.metaQuery<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','p','f') AND lower(c.relname) = lower($2)
        ORDER BY (c.relname = $2) DESC LIMIT 1`,
      [this.schema, table],
    );
    const actual = found[0]?.name;
    if (!actual) return undefined;
    const cols = await this.metaQuery<{ name: string; type: string; notnull: boolean }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [this.schema, actual],
    );
    const pks = await this.metaQuery<{ name: string }>(
      `SELECT a.attname AS name FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
        WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary`,
      [this.schema, actual],
    );
    const fks = await this.metaQuery<{ from_col: string; to_table: string; to_col: string }>(
      `SELECT a.attname AS from_col, rc.relname AS to_table, ra.attname AS to_col
         FROM pg_constraint k
         JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class rc ON rc.oid = k.confrelid
         JOIN LATERAL unnest(k.conkey, k.confkey) AS u(from_num, to_num) ON true
         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.from_num
         JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = u.to_num
        WHERE k.contype = 'f' AND n.nspname = $1 AND c.relname = $2`,
      [this.schema, actual],
    );
    const pkSet = new Set(pks.map((p) => p.name));
    const name = displayName(actual);
    return {
      name,
      columns: cols.map((c) => ({
        name: displayName(c.name),
        dbType: c.type.toUpperCase(),
        nullable: !c.notnull,
        isPrimaryKey: pkSet.has(c.name),
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: name,
        fromColumn: displayName(f.from_col),
        toTable: displayName(f.to_table),
        toColumn: displayName(f.to_col),
      })),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    const t = assertIdentifier(table);
    const c = assertIdentifier(column);
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await this.metaQuery<{ v: unknown }>(
      `SELECT DISTINCT ${c} AS v FROM ${this.schema}.${t} WHERE ${c} IS NOT NULL ORDER BY 1 LIMIT ${n}`,
    );
    return rows.map((r) => r.v);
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
    const client = await this.pool.connect();
    const pid = (client as unknown as { processID?: number }).processID;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      if (pid) void this.pool.query("SELECT pg_cancel_backend($1)", [pid]).catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let cursor: Cursor | undefined;
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(options.timeoutMs))}`);
      cursor = client.query(new Cursor(sql));
      const all = await cursor.read(options.maxRows + 1);
      const fields =
        (cursor as unknown as { _result?: { fields?: { name: string }[] } })._result?.fields ?? [];
      const truncated = all.length > options.maxRows;
      const rows = (truncated ? all.slice(0, options.maxRows) : all).map(upperKeys);
      const columns = fields.length ? fields.map((f) => displayName(f.name)) : Object.keys(rows[0] ?? {});
      return { columns, rows, rowCount: rows.length, truncated, elapsedMs: Date.now() - started };
    } catch (err) {
      const e = err as Error & { code?: string };
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (e.code === "57014")
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      if (e.code === "25006") throw new DataSourceError("SQL_INVALID", "Only read-only queries are allowed.");
      if (e.code && SQL_STATE_INVALID.test(e.code)) throw new DataSourceError("SQL_INVALID", e.message);
      throw new DataSourceError("DB_ERROR", e.message);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (cursor) await cursor.close().catch(() => undefined);
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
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
