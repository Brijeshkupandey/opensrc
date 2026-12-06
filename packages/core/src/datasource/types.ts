import type { Dialect } from "../config.js";

export interface ColumnInfo {
  name: string;
  /** Database type as declared (e.g. TEXT, NUMBER(10,2), DATE). */
  dbType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
}

export interface ForeignKeyInfo {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  foreignKeys: ForeignKeyInfo[];
}

export interface ExecuteOptions {
  /** Maximum rows returned. One extra row is fetched to detect truncation. */
  maxRows: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
}

export type CompileResult = { ok: true } | { ok: false; error: string };

/** Errors raised by data sources, with a stable code the agent can map to the contract. */
export class DataSourceError extends Error {
  constructor(
    public readonly code: "QUERY_TIMEOUT" | "QUERY_CANCELLED" | "SQL_INVALID" | "DB_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "DataSourceError";
  }
}

/**
 * Everything the agent needs from a database. Implementations: SQLite (dev), Oracle (prod).
 * Implementations must be read-only and must honour timeouts and cancellation.
 */
export interface DataSource {
  readonly dialect: Dialect;
  readonly description: string;
  /** Qualifier of the physical tables ("main" for SQLite, the owning schema for Oracle). Used by row security. */
  readonly baseQualifier: string;
  /**
   * Trusted lookup with named parameters (e.g. :user_id) — engine use only (entitlements), never for model SQL.
   * Returns at most 10,000 rows.
   */
  lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]>;
  /** Tables visible to the connected (read-only) user. */
  listTables(): Promise<string[]>;
  describeTable(table: string): Promise<TableInfo | undefined>;
  /** Up to `limit` distinct non-null values of a column (for describing categorical columns). */
  sampleValues(table: string, column: string, limit: number): Promise<unknown[]>;
  /** Compile the SQL without returning rows; reports syntax / unknown-object errors. */
  compile(sql: string): Promise<CompileResult>;
  execute(sql: string, options: ExecuteOptions): Promise<QueryResult>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Simple identifier check, used before interpolating table/column names into metadata SQL. */
export function assertIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$#]{0,127}$/.test(name))
    throw new DataSourceError("SQL_INVALID", `Invalid identifier: ${name}`);
  return name;
}
