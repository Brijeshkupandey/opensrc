import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import {
  assertIdentifier,
  DataSourceError,
  type CompileResult,
  type DataSource,
  type ExecuteOptions,
  type QueryResult,
  type TableInfo,
} from "./types.js";

/**
 * Query execution runs in a short-lived child process opened read-only. A slow or runaway
 * query is stopped by killing the process (SQLite's native loop cannot be interrupted from a
 * worker thread). Kept as an inline script so it runs identically under tsx, compiled JS, and
 * Electron (via ELECTRON_RUN_AS_NODE).
 */
const RUNNER_SOURCE = `
const { DatabaseSync } = require("node:sqlite");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const job = JSON.parse(input);
  const started = Date.now();
  let db;
  let reply;
  try {
    db = new DatabaseSync(job.path, { readOnly: true });
    const stmt = db.prepare(job.sql);
    const rows = [];
    let truncated = false;
    for (const row of stmt.iterate()) {
      if (rows.length >= job.maxRows) { truncated = true; break; }
      const plain = {};
      for (const k of Object.keys(row)) {
        const v = row[k];
        plain[k] = typeof v === "bigint" ? Number(v) : (v instanceof Uint8Array ? "[binary]" : v);
      }
      rows.push(plain);
    }
    const columns = stmt.columns ? stmt.columns().map((c) => c.name) : (rows[0] ? Object.keys(rows[0]) : []);
    reply = { ok: true, columns, rows, truncated, elapsedMs: Date.now() - started };
  } catch (err) {
    reply = { ok: false, error: String((err && err.message) || err) };
  } finally {
    try { db && db.close(); } catch {}
  }
  process.stdout.write(JSON.stringify(reply));
});
`;

type RunnerReply =
  | { ok: true; columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; elapsedMs: number }
  | { ok: false; error: string };

export class SqliteDataSource implements DataSource {
  readonly dialect = "sqlite" as const;
  readonly description: string;
  readonly baseQualifier = "main";
  private readonly meta: DatabaseSync;

  constructor(private readonly path: string) {
    if (!existsSync(path)) {
      throw new DataSourceError(
        "DB_ERROR",
        `SQLite database not found at ${path}. Create it first (for the demo pack: asksafe seed).`,
      );
    }
    this.meta = new DatabaseSync(path, { readOnly: true });
    this.description = `SQLite (${path})`;
  }

  async listTables(): Promise<string[]> {
    const rows = this.meta
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  async describeTable(table: string): Promise<TableInfo | undefined> {
    const name = (await this.listTables()).find((t) => t.toUpperCase() === table.toUpperCase());
    if (!name) return undefined;
    assertIdentifier(name);
    const cols = this.meta.prepare(`PRAGMA table_info("${name}")`).all() as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    const fks = this.meta.prepare(`PRAGMA foreign_key_list("${name}")`).all() as {
      table: string;
      from: string;
      to: string;
    }[];
    return {
      name,
      columns: cols.map((c) => ({
        name: c.name,
        dbType: c.type,
        nullable: c.notnull === 0,
        isPrimaryKey: c.pk > 0,
      })),
      foreignKeys: fks.map((f) => ({
        fromTable: name,
        fromColumn: f.from,
        toTable: f.table,
        toColumn: f.to,
      })),
    };
  }

  async sampleValues(table: string, column: string, limit: number): Promise<unknown[]> {
    assertIdentifier(table);
    assertIdentifier(column);
    const rows = this.meta
      .prepare(
        `SELECT DISTINCT "${column}" AS v FROM "${table}" WHERE "${column}" IS NOT NULL ORDER BY 1 LIMIT ?`,
      )
      .all(limit) as { v: unknown }[];
    return rows.map((r) => r.v);
  }

  async compile(sql: string): Promise<CompileResult> {
    try {
      // Preparing compiles the statement (syntax, tables, columns) without executing it.
      this.meta.prepare(sql);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  execute(sql: string, options: ExecuteOptions): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted)
        return reject(new DataSourceError("QUERY_CANCELLED", "Query was cancelled."));
      const child = spawn(process.execPath, ["--no-warnings", "-e", RUNNER_SOURCE], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() =>
          reject(
            new DataSourceError("QUERY_TIMEOUT", `Query exceeded ${options.timeoutMs} ms and was stopped.`),
          ),
        );
      }, options.timeoutMs);
      const onAbort = () => {
        child.kill("SIGKILL");
        finish(() => reject(new DataSourceError("QUERY_CANCELLED", "Query was cancelled.")));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
      child.once("error", (err) => finish(() => reject(new DataSourceError("DB_ERROR", err.message))));
      child.once("close", (code) => {
        finish(() => {
          let msg: RunnerReply;
          try {
            msg = JSON.parse(stdout) as RunnerReply;
          } catch {
            return reject(
              new DataSourceError(
                "DB_ERROR",
                `Query runner failed (exit ${code}): ${stderr.trim().slice(0, 500)}`,
              ),
            );
          }
          if (!msg.ok) return reject(new DataSourceError("SQL_INVALID", msg.error));
          resolve({
            columns: msg.columns,
            rows: msg.rows,
            rowCount: msg.rows.length,
            truncated: msg.truncated,
            elapsedMs: msg.elapsedMs,
          });
        });
      });
      child.stdin.end(JSON.stringify({ path: this.path, sql, maxRows: options.maxRows }));
    });
  }

  async lookup(sql: string, params: Record<string, string>): Promise<Record<string, unknown>[]> {
    const rows = this.meta.prepare(sql).all(params) as Record<string, unknown>[];
    return rows.slice(0, 10_000);
  }

  async ping(): Promise<void> {
    this.meta.prepare("SELECT 1").get();
  }

  async close(): Promise<void> {
    this.meta.close();
  }
}
