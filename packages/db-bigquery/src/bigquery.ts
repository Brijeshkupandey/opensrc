/**
 * Google BigQuery data source.
 *
 * Safety: every query is first sent as a free dry run, which must report a SELECT statement and an estimated
 * scan within `maximumBytesBilled` (default 10 GB); the real job then runs with the same byte cap enforced by
 * BigQuery, a job time limit, the configured default dataset (so queries name tables without a project or
 * dataset) and cancellation. Read at most maxRows + 1 rows. The service account should only have
 * BigQuery Data Viewer on the dataset and Job User on the project (see docs).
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

export interface BigQueryOptions {
  /** bigquery://PROJECT/DATASET?location=US&maximumBytesBilled=10000000000&keyFile=/path/key.json */
  url: string;
  /** Dataset that holds the tables (overrides the URL's). */
  dataset?: string;
}

export interface BigQuerySettings {
  projectId: string;
  datasetId: string;
  location?: string;
  keyFilename?: string;
  maximumBytesBilled: number;
}

const DEFAULT_MAX_BYTES = 10_000_000_000; // 10 GB

/** Read the connection URL. */
export function parseBigQueryUrl(url: string, dataset?: string): BigQuerySettings {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DataSourceError("DB_ERROR", "DATABASE_URL is not a valid bigquery:// URL.");
  }
  if (u.protocol !== "bigquery:")
    throw new DataSourceError("DB_ERROR", "DATABASE_URL must look like bigquery://PROJECT/DATASET.");
  const projectId = decodeURIComponent(u.hostname);
  const datasetId = dataset ?? decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!/^[a-z][a-z0-9-]{4,62}[a-z0-9]$/.test(projectId))
    throw new DataSourceError("DB_ERROR", `"${projectId}" is not a valid Google Cloud project id.`);
  if (!datasetId) throw new DataSourceError("DB_ERROR", "Name the dataset: bigquery://PROJECT/DATASET.");
  assertIdentifier(datasetId);
  const max = u.searchParams.get("maximumBytesBilled");
  const maximumBytesBilled = max === null ? DEFAULT_MAX_BYTES : Number(max);
  if (!Number.isSafeInteger(maximumBytesBilled) || maximumBytesBilled <= 0)
    throw new DataSourceError("DB_ERROR", "maximumBytesBilled must be a positive whole number of bytes.");
  return {
    projectId,
    datasetId,
    location: u.searchParams.get("location") ?? undefined,
    keyFilename: u.searchParams.get("keyFile") ?? undefined,
    maximumBytesBilled,
  };
}

// The parts of the @google-cloud/bigquery client the adapter uses (tests pass a fake with the same shape).
export interface BqField {
  name: string;
  type?: string;
  mode?: string;
}
export interface BqJob {
  metadata?: { statistics?: { query?: { statementType?: string; totalBytesProcessed?: string } } };
  getQueryResults(opts: {
    maxResults: number;
    autoPaginate: false;
    timeoutMs?: number;
    wrapIntegers?: boolean;
  }): Promise<[Record<string, unknown>[], unknown, { schema?: { fields?: BqField[] }; totalRows?: string }?]>;
  cancel(): Promise<unknown>;
}
export interface BqTableMeta {
  schema?: { fields?: BqField[] };
  tableConstraints?: {
    primaryKey?: { columns?: string[] };
    foreignKeys?: {
      referencedTable?: { tableId?: string };
      columnReferences?: { referencingColumn?: string; referencedColumn?: string }[];
    }[];
  };
}
export interface BqClient {
  createQueryJob(opts: Record<string, unknown>): Promise<[BqJob, ...unknown[]]>;
  dataset(id: string): {
    getMetadata(): Promise<unknown>;
    getTables(): Promise<[{ id?: string }[], ...unknown[]]>;
    table(id: string): { getMetadata(): Promise<[BqTableMeta, ...unknown[]]> };
  };
}

/** BigQuery values (dates, numerics, big integers) as JSON-friendly values. */
export function normaliseValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return "[binary]";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const o = v as { value?: unknown; toNumber?: () => number; constructor?: { name?: string } };
    if (typeof o.value === "string") return o.value; // BigQueryDate, BigQueryTimestamp, BigQueryInt, …
    if (o.constructor?.name === "Big") return Number(String(v)); // NUMERIC / BIGNUMERIC
    if (Array.isArray(v)) return v.map(normaliseValue);
  }
  return v;
}

const INVALID_REASONS = new Set(["invalidQuery", "invalid", "notFound"]);

export class BigQueryDataSource implements DataSource {
  readonly dialect = "bigquery" as const;
  readonly description: string;

  constructor(
    private readonly client: BqClient,
    readonly settings: BigQuerySettings,
  ) {
    this.description = `BigQuery (${settings.projectId}.${settings.datasetId})`;
  }

  static async connect(opts: BigQueryOptions): Promise<BigQueryDataSource> {
    const settings = parseBigQueryUrl(opts.url, opts.dataset);
    let mod: { BigQuery: new (o: Record<string, unknown>) => unknown };
    try {
      mod = (await import("@google-cloud/bigquery")) as unknown as typeof mod;
    } catch {
      throw new DataSourceError("DB_ERROR", 'The "@google-cloud/bigquery" package is not installed.');
    }
    const client = new mod.BigQuery({
      projectId: settings.projectId,
      location: settings.location,
      ...(settings.keyFilename ? { keyFilename: settings.keyFilename } : {}),
      userAgent: "asksafe",
    }) as unknown as BqClient;
    const ds = new BigQueryDataSource(client, settings);
    try {
      await client.dataset(settings.datasetId).getMetadata();
    } catch (err) {
      throw new DataSourceError(
        "DB_ERROR",
        `Could not open BigQuery dataset ${ds.baseQualifier}: ${(err as Error).message}`,
      );
    }
    return ds;
  }

  /** Physical tables are named dataset.TABLE (the project is the job's default). */
  get baseQualifier(): string {
    return this.settings.datasetId;
  }

  private jobOptions(query: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      query,
      useLegacySql: false,
      location: this.settings.location,
      defaultDataset: { projectId: this.settings.projectId, datasetId: this.settings.datasetId },
      maximumBytesBilled: String(this.settings.maximumBytesBilled),
      labels: { app: "asksafe" },
      ...extra,
    };
  }

  /** Free dry run: compiles the query and reports its statement type and estimated bytes. */
  private async dryRun(
    query: string,
    params?: Record<string, string>,
  ): Promise<{ type: string; bytes: number }> {
    const [job] = await this.client.createQueryJob(
      this.jobOptions(query, { dryRun: true, ...(params ? { params } : {}) }),
    );
    const q = job.metadata?.statistics?.query;
    return { type: (q?.statementType ?? "").toUpperCase(), bytes: Number(q?.totalBytesProcessed ?? 0) };
  }

  /** Dry run, then refuse anything that is not a SELECT or would scan more than the cap. */
  private async check(query: string, params?: Record<string, string>): Promise<void> {
    const { type, bytes } = await this.dryRun(query, params);
    if (type !== "SELECT")
      throw new DataSourceError(
        "SQL_INVALID",
        `Only read-only queries are allowed (BigQuery reports ${type || "unknown"}).`,
      );
    if (bytes > this.settings.maximumBytesBilled)
      throw new DataSourceError(
        "SQL_INVALID",
        `This query would scan about ${formatBytes(bytes)}, above the ${formatBytes(this.settings.maximumBytesBilled)} limit. ` +
          `Narrow the date range or filters.`,
      );
  }

  private async run(
    query: string,
    options: ExecuteOptions,
    params?: Record<string, string>,
  ): Promise<{ rows: Record<string, unknown>[]; columns: string[]; truncated: boolean }> {
    await this.check(query, params);
    const [job] = await this.client.createQueryJob(
      this.jobOptions(query, { jobTimeoutMs: options.timeoutMs, ...(params ? { params } : {}) }),
    );
    let cancelled = false;
    let timedOut = false;
    const stop = () => void job.cancel().catch(() => undefined);
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs + 1000);
    try {
      const [rows, , response] = await job.getQueryResults({
        maxResults: options.maxRows + 1,
        autoPaginate: false,
        timeoutMs: options.timeoutMs,
        wrapIntegers: false,
      });
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      if (timedOut)
        throw new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`);
      const total = Number(response?.totalRows ?? rows.length);
      const truncated = rows.length > options.maxRows || total > options.maxRows;
      const kept = rows.slice(0, options.maxRows).map((r) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) out[k] = normaliseValue(v);
        return out;
      });
      const columns = response?.schema?.fields?.map((f) => f.name) ?? Object.keys(kept[0] ?? {});
      return { rows: kept, columns, truncated };
    } catch (err) {
      if (err instanceof DataSourceError) throw err;
      if (cancelled) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
      throw classify(err, options.timeoutMs, timedOut);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    // Named parameters keep the same :name spelling as other adapters; BigQuery writes them @name.
    const used: Record<string, string> = {};
    const text = sql.replace(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      if (!(name in params)) throw new DataSourceError("SQL_INVALID", `Missing parameter :${name}`);
      used[name] = params[name]!;
      return `@${name}`;
    });
    const r = await this.run(text, { maxRows: 10_000, timeoutMs: 30_000 }, used);
    return r.rows;
  }

  async listTables(): Promise<string[]> {
    const [tables] = await this.client.dataset(this.settings.datasetId).getTables();
    return tables
      .map((t) => t.id ?? "")
      .filter(Boolean)
      .sort();
  }

  /** The stored spelling of a table (BigQuery table names are case-sensitive). */
  private async actualName(table: string): Promise<string | undefined> {
    const names = await this.listTables();
    return names.find((n) => n === table) ?? names.find((n) => n.toLowerCase() === table.toLowerCase());
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    assertIdentifier(table);
    const name = await this.actualName(table);
    if (!name) return undefined;
    const [meta] = await this.client.dataset(this.settings.datasetId).table(name).getMetadata();
    const pk = new Set(meta.tableConstraints?.primaryKey?.columns ?? []);
    return {
      name,
      columns: (meta.schema?.fields ?? []).map((f) => ({
        name: f.name,
        dbType: f.type ?? "UNKNOWN",
        nullable: f.mode !== "REQUIRED",
        isPrimaryKey: pk.has(f.name),
      })),
      foreignKeys: (meta.tableConstraints?.foreignKeys ?? []).flatMap((fk) =>
        (fk.columnReferences ?? []).map((c) => ({
          fromTable: name,
          fromColumn: c.referencingColumn ?? "",
          toTable: fk.referencedTable?.tableId ?? "",
          toColumn: c.referencedColumn ?? "",
        })),
      ),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    assertIdentifier(column);
    const name = await this.actualName(assertIdentifier(table));
    if (!name) throw new DataSourceError("SQL_INVALID", `Unknown table ${table}`);
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const r = await this.run(
      `SELECT DISTINCT \`${column}\` AS v FROM \`${this.settings.datasetId}.${name}\` WHERE \`${column}\` IS NOT NULL ORDER BY 1 LIMIT ${n}`,
      { maxRows: n, timeoutMs: 30_000 },
    );
    return r.rows.map((x) => x.v);
  }

  async compile(sql: string): Promise<CompileResult> {
    try {
      await this.check(sql);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    if (options.signal?.aborted) throw new DataSourceError("QUERY_CANCELLED", "Query was cancelled.");
    const started = Date.now();
    const r = await this.run(sql, options);
    return {
      columns: r.columns,
      rows: r.rows,
      rowCount: r.rows.length,
      truncated: r.truncated,
      elapsedMs: Date.now() - started,
    };
  }

  async ping(): Promise<void> {
    await this.dryRun("SELECT 1");
  }

  async close(): Promise<void> {
    // The client holds no sockets that need closing.
  }
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function classify(err: unknown, timeoutMs: number, timedOut: boolean): DataSourceError {
  const e = err as Error & { errors?: { reason?: string }[]; code?: number };
  const reason = e.errors?.[0]?.reason ?? "";
  if (timedOut || /timeout|deadline/i.test(reason + e.message))
    return new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${timeoutMs} ms and was stopped.`);
  if (reason === "bytesBilledLimitExceeded")
    return new DataSourceError("SQL_INVALID", "This query would scan more data than the configured limit.");
  if (INVALID_REASONS.has(reason) || e.code === 400) return new DataSourceError("SQL_INVALID", e.message);
  return new DataSourceError("DB_ERROR", e.message);
}
