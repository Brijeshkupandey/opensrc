/**
 * Chat-style conversation history: every conversation has a title, a list of turns (question + the full
 * response the user saw), and can be listed, resumed, renamed, pinned, searched and deleted — like the
 * conversation sidebar of a chat app. The desktop app will use the same store.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentResponse,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  ListConversationsOptions,
} from "../contracts.js";

/** Rows kept per turn in history (the full result can be re-run from the stored SQL). */
export const HISTORY_ROW_LIMIT = 500;

export interface ConversationStore {
  create(opts?: { id?: string; userId?: string; title?: string }): Promise<ConversationSummary>;
  get(id: string): Promise<ConversationDetail | undefined>;
  appendTurn(id: string, question: string, response: AgentResponse): Promise<ConversationTurn>;
  list(opts?: ListConversationsOptions): Promise<ConversationSummary[]>;
  rename(id: string, title: string): Promise<boolean>;
  setPinned(id: string, pinned: boolean): Promise<boolean>;
  delete(id: string): Promise<boolean>;
  /** Delete conversations last updated before `beforeIso`. Returns how many were deleted. */
  purge(beforeIso: string): Promise<number>;
  /** Delete all conversations of a user (or all, when userId is undefined). */
  clear(userId?: string): Promise<number>;
  close(): Promise<void>;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export function assertConversationId(id: string): string {
  if (!ID_RE.test(id)) throw new Error("Invalid conversation id");
  return id;
}

/** Title from the first question: trimmed, single line, max 60 chars, no trailing punctuation. */
export function titleFromQuestion(question: string): string {
  const one = question
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?.!]+$/, "");
  const t = one.length > 60 ? `${one.slice(0, 57).replace(/\s+\S*$/, "")}…` : one;
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "New conversation";
}

function trimForStorage(response: AgentResponse): { response: AgentResponse; rowsStored: number } {
  const rows = response.rows.slice(0, HISTORY_ROW_LIMIT);
  return { response: { ...response, rows }, rowsStored: rows.length };
}

// ---------------------------------------------------------------------------
// SQLite store (default)
// ---------------------------------------------------------------------------

export class SqliteConversationStore implements ConversationStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS conversations (
        id          TEXT PRIMARY KEY,
        user_id     TEXT,
        title       TEXT NOT NULL,
        title_auto  INTEGER NOT NULL DEFAULT 1,
        pinned      INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        seq             INTEGER NOT NULL,
        at              TEXT NOT NULL,
        question        TEXT NOT NULL,
        status          TEXT NOT NULL,
        summary         TEXT NOT NULL,
        sql             TEXT,
        rows_stored     INTEGER NOT NULL,
        response_json   TEXT NOT NULL,
        PRIMARY KEY (conversation_id, seq)
      );
      CREATE INDEX IF NOT EXISTS ix_conv_user_updated ON conversations(user_id, updated_at DESC);
    `);
  }

  async create(opts: { id?: string; userId?: string; title?: string } = {}): Promise<ConversationSummary> {
    const id = assertConversationId(opts.id ?? randomUUID());
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO conversations (id, user_id, title, title_auto, pinned, created_at, updated_at) VALUES (?,?,?,?,0,?,?)",
      )
      .run(id, opts.userId ?? null, opts.title ?? "New conversation", opts.title ? 0 : 1, now, now);
    return (await this.summary(id))!;
  }

  private async summary(id: string): Promise<ConversationSummary | undefined> {
    const row = this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = c.id) AS turn_count,
                (SELECT question FROM turns t WHERE t.conversation_id = c.id ORDER BY seq DESC LIMIT 1) AS last_question
           FROM conversations c WHERE c.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? toSummary(row) : undefined;
  }

  async get(id: string): Promise<ConversationDetail | undefined> {
    if (!ID_RE.test(id)) return undefined;
    const summary = await this.summary(id);
    if (!summary) return undefined;
    const rows = this.db
      .prepare(
        "SELECT seq, at, question, rows_stored, response_json FROM turns WHERE conversation_id = ? ORDER BY seq",
      )
      .all(id) as { seq: number; at: string; question: string; rows_stored: number; response_json: string }[];
    return {
      ...summary,
      turns: rows.map((r) => ({
        seq: r.seq,
        at: r.at,
        question: r.question,
        rowsStored: r.rows_stored,
        response: JSON.parse(r.response_json) as AgentResponse,
      })),
    };
  }

  async appendTurn(id: string, question: string, response: AgentResponse): Promise<ConversationTurn> {
    const at = new Date().toISOString();
    const { response: stored, rowsStored } = trimForStorage(response);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const next = (
        this.db
          .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM turns WHERE conversation_id = ?")
          .get(id) as {
          n: number;
        }
      ).n;
      this.db
        .prepare(
          `INSERT INTO turns (conversation_id, seq, at, question, status, summary, sql, rows_stored, response_json)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          next,
          at,
          question,
          response.status,
          response.summary,
          response.sql ?? null,
          rowsStored,
          JSON.stringify(stored),
        );
      this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(at, id);
      if (next === 1) {
        this.db
          .prepare("UPDATE conversations SET title = ? WHERE id = ? AND title_auto = 1")
          .run(titleFromQuestion(question), id);
      }
      this.db.exec("COMMIT");
      return { seq: next, at, question, response: stored, rowsStored };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async list(opts: ListConversationsOptions = {}): Promise<ConversationSummary[]> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.userId) {
      where.push("c.user_id = ?");
      params.push(opts.userId);
    }
    if (opts.search?.trim()) {
      const like = `%${opts.search.trim().replace(/[%_]/g, (m) => `\\${m}`)}%`;
      where.push(
        `(c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id AND (t.question LIKE ? ESCAPE '\\' OR t.summary LIKE ? ESCAPE '\\')))`,
      );
      params.push(like, like, like);
    }
    params.push(opts.limit ?? 50);
    const rows = this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = c.id) AS turn_count,
                (SELECT question FROM turns t WHERE t.conversation_id = c.id ORDER BY seq DESC LIMIT 1) AS last_question
           FROM conversations c ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY c.pinned DESC, c.updated_at DESC LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map(toSummary);
  }

  async rename(id: string, title: string): Promise<boolean> {
    const t = title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!t) return false;
    return (
      this.db.prepare("UPDATE conversations SET title = ?, title_auto = 0 WHERE id = ?").run(t, id).changes >
      0
    );
  }

  async setPinned(id: string, pinned: boolean): Promise<boolean> {
    return (
      this.db.prepare("UPDATE conversations SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id).changes > 0
    );
  }

  async delete(id: string): Promise<boolean> {
    return this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id).changes > 0;
  }

  async purge(beforeIso: string): Promise<number> {
    return Number(this.db.prepare("DELETE FROM conversations WHERE updated_at < ?").run(beforeIso).changes);
  }

  async clear(userId?: string): Promise<number> {
    const r =
      userId === undefined
        ? this.db.prepare("DELETE FROM conversations").run()
        : this.db.prepare("DELETE FROM conversations WHERE user_id = ?").run(userId);
    this.db.exec("VACUUM");
    return Number(r.changes);
  }

  async close(): Promise<void> {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}

function toSummary(row: Record<string, unknown>): ConversationSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    userId: row.user_id == null ? undefined : String(row.user_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    turnCount: Number(row.turn_count ?? 0),
    lastQuestion: row.last_question == null ? undefined : String(row.last_question),
    pinned: Number(row.pinned) === 1,
  };
}

// ---------------------------------------------------------------------------
// In-memory store (tests, evaluations)
// ---------------------------------------------------------------------------

export class MemoryConversationStore implements ConversationStore {
  private readonly convs = new Map<string, ConversationDetail & { titleAuto: boolean }>();

  async create(opts: { id?: string; userId?: string; title?: string } = {}): Promise<ConversationSummary> {
    const id = assertConversationId(opts.id ?? randomUUID());
    const now = new Date().toISOString();
    const c = {
      id,
      userId: opts.userId,
      title: opts.title ?? "New conversation",
      titleAuto: !opts.title,
      createdAt: now,
      updatedAt: now,
      turnCount: 0,
      pinned: false,
      turns: [],
    };
    this.convs.set(id, c);
    return strip(c);
  }

  async get(id: string) {
    const c = this.convs.get(id);
    return c ? { ...strip(c), turns: structuredClone(c.turns) } : undefined;
  }

  async appendTurn(id: string, question: string, response: AgentResponse): Promise<ConversationTurn> {
    const c = this.convs.get(id);
    if (!c) throw new Error(`Unknown conversation ${id}`);
    const { response: stored, rowsStored } = trimForStorage(response);
    const turn = {
      seq: c.turns.length + 1,
      at: new Date().toISOString(),
      question,
      response: structuredClone(stored),
      rowsStored,
    };
    c.turns.push(turn);
    c.turnCount = c.turns.length;
    c.lastQuestion = question;
    c.updatedAt = turn.at;
    if (turn.seq === 1 && c.titleAuto) c.title = titleFromQuestion(question);
    return turn;
  }

  async list(opts: ListConversationsOptions = {}) {
    const s = opts.search?.trim().toLowerCase();
    return [...this.convs.values()]
      .filter((c) => !opts.userId || c.userId === opts.userId)
      .filter(
        (c) =>
          !s ||
          c.title.toLowerCase().includes(s) ||
          c.turns.some(
            (t) => t.question.toLowerCase().includes(s) || t.response.summary.toLowerCase().includes(s),
          ),
      )
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, opts.limit ?? 50)
      .map(strip);
  }

  async rename(id: string, title: string) {
    const c = this.convs.get(id);
    if (!c || !title.trim()) return false;
    c.title = title.trim();
    c.titleAuto = false;
    return true;
  }

  async setPinned(id: string, pinned: boolean) {
    const c = this.convs.get(id);
    if (!c) return false;
    c.pinned = pinned;
    return true;
  }

  async delete(id: string) {
    return this.convs.delete(id);
  }

  async purge(beforeIso: string) {
    let n = 0;
    for (const [id, c] of this.convs)
      if (c.updatedAt < beforeIso) {
        this.convs.delete(id);
        n++;
      }
    return n;
  }

  async clear(userId?: string) {
    let n = 0;
    for (const [id, c] of this.convs)
      if (userId === undefined || c.userId === userId) {
        this.convs.delete(id);
        n++;
      }
    return n;
  }

  async close() {}
}

function strip(c: ConversationDetail & { titleAuto: boolean }): ConversationSummary {
  const { turns: _t, titleAuto: _a, ...rest } = c;
  return { ...rest };
}
