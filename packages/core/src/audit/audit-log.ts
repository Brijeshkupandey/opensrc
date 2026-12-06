import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

export type AuditEventType =
  | "question"
  | "sql_rejected"
  | "access_denied"
  | "query"
  | "answer"
  | "error"
  | "export"
  | "rerun"
  | "history_delete"
  | "history_purge"
  | "history_clear";

export interface AuditEvent {
  at: string;
  sessionId: string;
  userId?: string;
  event: AuditEventType;
  question?: string;
  sql?: string;
  status?: string;
  rowCount?: number;
  elapsedMs?: number;
  issues?: string[];
  message?: string;
  format?: string;
  file?: string;
  privacy?: string;
}

/** A stored audit line: the event plus its position in the hash chain. */
export interface AuditRecord extends AuditEvent {
  seq: number;
  prev: string;
  hash: string;
}

export interface AuditLog {
  write(event: Omit<AuditEvent, "at">): Promise<void>;
}

const GENESIS = "0".repeat(64);
const hashOf = (prev: string, body: string) =>
  createHash("sha256").update(prev).update("\n").update(body).digest("hex");

/**
 * Append-only JSON Lines audit log, one file per day, tamper-evident: every line carries the SHA-256 of the
 * previous line, so editing or deleting a line breaks the chain (`verifyAuditFile`). Never contains credentials.
 * Writes are serialised so the chain stays intact under concurrency.
 */
export class FileAuditLog implements AuditLog {
  private queue: Promise<void> = Promise.resolve();
  private last = new Map<string, { seq: number; hash: string }>();
  private ready: Promise<unknown>;

  constructor(
    private readonly dir: string,
    private readonly opts: { retentionDays?: number } = {},
  ) {
    this.ready = mkdir(dir, { recursive: true }).then(() => this.applyRetention());
  }

  write(event: Omit<AuditEvent, "at">): Promise<void> {
    this.queue = this.queue.then(() => this.append(event)).catch(() => undefined);
    return this.queue;
  }

  private async tail(file: string): Promise<{ seq: number; hash: string }> {
    const cached = this.last.get(file);
    if (cached) return cached;
    if (!existsSync(file)) return { seq: 0, hash: GENESIS };
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n").filter(Boolean);
    const lastLine = lines.at(-1);
    if (!lastLine) return { seq: 0, hash: GENESIS };
    try {
      const r = JSON.parse(lastLine) as Partial<AuditRecord>;
      return { seq: r.seq ?? lines.length, hash: r.hash ?? GENESIS };
    } catch {
      return { seq: lines.length, hash: hashOf(GENESIS, lastLine) };
    }
  }

  private async append(event: Omit<AuditEvent, "at">): Promise<void> {
    try {
      await this.ready;
      const at = new Date().toISOString();
      const file = path.join(this.dir, `audit-${at.slice(0, 10)}.jsonl`);
      const prev = await this.tail(file);
      const seq = prev.seq + 1;
      const body = JSON.stringify({ at, ...event, seq, prev: prev.hash });
      const hash = hashOf(prev.hash, body);
      await appendFile(file, `${body.slice(0, -1)},"hash":"${hash}"}\n`, "utf8");
      this.last.set(file, { seq, hash });
    } catch {
      // Auditing must never break answering; failures are surfaced by `agent doctor` / audit verify.
    }
  }

  private applyRetention(): void {
    const days = this.opts.retentionDays ?? 0;
    if (!days) return;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    for (const f of readdirSync(this.dir)) {
      const m = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1]! < cutoff) rmSync(path.join(this.dir, f), { force: true });
    }
  }
}

export interface AuditVerifyResult {
  file: string;
  ok: boolean;
  lines: number;
  /** 1-based line number of the first broken link. */
  brokenAt?: number;
  reason?: string;
}

/** Check the hash chain of one audit file. */
export function verifyAuditFile(file: string): AuditVerifyResult {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let rec: AuditRecord;
    try {
      rec = JSON.parse(line) as AuditRecord;
    } catch {
      return { file, ok: false, lines: lines.length, brokenAt: i + 1, reason: "not valid JSON" };
    }
    if (rec.prev !== prev)
      return { file, ok: false, lines: lines.length, brokenAt: i + 1, reason: "previous-hash mismatch" };
    const suffix = `,"hash":"${rec.hash}"}`;
    if (!line.endsWith(suffix))
      return { file, ok: false, lines: lines.length, brokenAt: i + 1, reason: "hash field missing" };
    const body = `${line.slice(0, -suffix.length)}}`;
    if (hashOf(prev, body) !== rec.hash)
      return { file, ok: false, lines: lines.length, brokenAt: i + 1, reason: "content changed" };
    if (rec.seq !== i + 1)
      return { file, ok: false, lines: lines.length, brokenAt: i + 1, reason: "sequence gap" };
    prev = rec.hash;
  }
  return { file, ok: true, lines: lines.length };
}

/** Verify every audit file in a folder. */
export function verifyAuditFolder(dir: string): AuditVerifyResult[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^audit-.*\.jsonl$/.test(f))
    .sort()
    .map((f) => verifyAuditFile(path.join(dir, f)));
}

export class MemoryAuditLog implements AuditLog {
  readonly events: AuditEvent[] = [];
  async write(event: Omit<AuditEvent, "at">): Promise<void> {
    this.events.push({ at: new Date().toISOString(), ...event });
  }
}
