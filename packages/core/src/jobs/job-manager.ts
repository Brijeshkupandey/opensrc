import type { QueryJobInfo, QueryJobStatus } from "../contracts.js";
import { DataSourceError, type DataSource, type QueryResult } from "../datasource/types.js";

export interface QueryJob {
  id: string;
  sql: string;
  status: QueryJobStatus;
  submittedAt: number;
  finishedAt?: number;
  result?: QueryResult;
  error?: { code: DataSourceError["code"]; message: string };
  controller: AbortController;
  done: Promise<void>;
}

/**
 * Asynchronous query jobs: submit returns immediately with a job id; callers can wait,
 * poll status, fetch results, or cancel. Finished jobs are kept for `retentionMs`.
 */
export class QueryJobManager {
  private readonly jobs = new Map<string, QueryJob>();
  private seq = 0;

  constructor(
    private readonly ds: DataSource,
    private readonly defaults: { maxRows: number; timeoutMs: number },
    private readonly retentionMs = 30 * 60_000,
  ) {}

  /**
   * Start a query. `sql` is what users see (the model's query); `opts.execSql` is what actually runs
   * (the same query with row-level security applied). They differ only when row security is active.
   */
  submit(sql: string, opts: { maxRows?: number; timeoutMs?: number; execSql?: string } = {}): QueryJob {
    this.gc();
    const id = `Q-${(++this.seq).toString().padStart(4, "0")}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    const controller = new AbortController();
    const job: QueryJob = {
      id,
      sql,
      status: "RUNNING",
      submittedAt: Date.now(),
      controller,
      done: Promise.resolve(),
    };
    job.done = this.ds
      .execute(opts.execSql ?? sql, {
        maxRows: opts.maxRows ?? this.defaults.maxRows,
        timeoutMs: opts.timeoutMs ?? this.defaults.timeoutMs,
        signal: controller.signal,
      })
      .then((result) => {
        job.result = result;
        job.status = "SUCCEEDED";
      })
      .catch((err: unknown) => {
        const e =
          err instanceof DataSourceError
            ? err
            : new DataSourceError("DB_ERROR", String((err as Error)?.message ?? err));
        job.error = { code: e.code, message: e.message };
        job.status =
          e.code === "QUERY_TIMEOUT" ? "TIMED_OUT" : e.code === "QUERY_CANCELLED" ? "CANCELLED" : "FAILED";
      })
      .finally(() => {
        job.finishedAt = Date.now();
      });
    this.jobs.set(id, job);
    return job;
  }

  get(id: string): QueryJob | undefined {
    return this.jobs.get(id);
  }

  /** Wait until the job finishes or `ms` elapses, whichever comes first. */
  async wait(id: string, ms: number): Promise<QueryJob | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.status !== "RUNNING") return job;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.done, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
    return job;
  }

  cancel(id: string): QueryJob | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "RUNNING") job.controller.abort();
    return job;
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) if (job.status === "RUNNING") job.controller.abort();
  }

  info(job: QueryJob): QueryJobInfo {
    return {
      jobId: job.id,
      status: job.status,
      elapsedMs: (job.finishedAt ?? Date.now()) - job.submittedAt,
      rowCount: job.result?.rowCount,
      truncated: job.result?.truncated,
      error: job.error?.message,
    };
  }

  private gc(): void {
    const cutoff = Date.now() - this.retentionMs;
    for (const [id, job] of this.jobs) if (job.finishedAt && job.finishedAt < cutoff) this.jobs.delete(id);
  }
}
