import path from "node:path";
import {
  AgentRequest,
  type AgentResponse,
  type ConversationDetail,
  type ConversationSummary,
  type ErrorCode,
  type ListConversationsOptions,
} from "./contracts.js";
import { effectivePrivacy, loadConfig, todayIso, type AgentConfig } from "./config.js";
import type { AgentPack } from "./pack.js";
import { assertProviderAllowed, type PrivacyMode } from "./policy.js";
import { EntitlementError, normaliseUser, RowSecurity, type Entitlements } from "./security/row-security.js";
import { createDataSource, type DataSource } from "./datasource/index.js";
import { SemanticModel } from "./semantic/model.js";
import type { GuardPolicy } from "./guardrails/sql-guard.js";
import { QueryJobManager } from "./jobs/job-manager.js";
import { FileAuditLog, type AuditLog } from "./audit/audit-log.js";
import { SqliteConversationStore, type ConversationStore } from "./memory/conversation-store.js";
import { checkSql } from "./guardrails/sql-guard.js";
import type { QueryResult } from "./datasource/types.js";
import { buildSystemPrompt } from "./skill/system-prompt.js";
import { executeTool, newTurnState, toolSpecs, type ToolEnv, type TurnState } from "./tools/index.js";
import type { ChatTurn, ModelProvider } from "./llm/types.js";
import { effectiveBaseUrl, LazyModelProvider } from "./llm/index.js";
import { buildReportDefinition, describeColumns } from "./result/shape.js";

export interface DataAgentOptions {
  /** The product this agent serves (vocabulary, prompt, security rules). */
  pack?: AgentPack;
  config?: Partial<AgentConfig>;
  /** Read environment variables / .env (default true). Embedding hosts pass false and give full config. */
  fromEnv?: boolean;
  /** Inject a provider (tests, custom runtimes). Defaults to the configured one. */
  provider?: ModelProvider;
  dataSource?: DataSource;
  store?: ConversationStore;
  audit?: AuditLog;
}

/** Recent turns given to the model in full detail; older turns are summarised in one line each. */
const DETAILED_TURNS = 6;
const DIGEST_TURNS = 30;

/**
 * The Data Agent: business question in, explained answer + data + report definition out.
 * UI-independent; hosted by the CLI today and by the Electron app later.
 */
export class DataAgent {
  private readonly entitlementCache = new Map<string, { ent: Entitlements; at: number }>();

  private constructor(
    readonly config: AgentConfig,
    readonly ds: DataSource,
    private semantic: SemanticModel,
    private readonly provider: ModelProvider,
    private readonly store: ConversationStore,
    private readonly audit: AuditLog,
    private readonly jobs: QueryJobManager,
    readonly pack: AgentPack | undefined,
  ) {}

  static async create(opts: DataAgentOptions = {}): Promise<DataAgent> {
    const loaded = loadConfig(opts.config, { fromEnv: opts.fromEnv, pack: opts.pack });
    // The policy caps what user settings may ask for.
    const config: AgentConfig = {
      ...loaded,
      limits: { ...loaded.limits, maxRows: Math.min(loaded.limits.maxRows, loaded.policy.maxRows) },
    };
    if (!opts.provider)
      assertProviderAllowed(config.policy, config.llm.provider, effectiveBaseUrl(config.llm));
    const ds = opts.dataSource ?? (await createDataSource(config));
    const model = SemanticModel.load(config.semanticModelPath, config.dialect, todayIso(config));
    const provider = opts.provider ?? new LazyModelProvider(config);
    const store = opts.store ?? new SqliteConversationStore(path.join(config.dataDir, "history.db"));
    const audit =
      opts.audit ??
      new FileAuditLog(path.join(config.dataDir, "audit"), {
        retentionDays: config.policy.auditRetentionDays,
      });
    const jobs = new QueryJobManager(ds, {
      maxRows: config.limits.maxRows,
      timeoutMs: config.limits.queryTimeoutMs,
    });
    const agent = new DataAgent(config, ds, model, provider, store, audit, jobs, opts.pack);
    await agent.applyRetention();
    return agent;
  }

  /** Delete conversations older than the policy's retention period. */
  async applyRetention(): Promise<number> {
    const days = this.config.policy.historyRetentionDays;
    if (!days) return 0;
    const before = new Date(Date.now() - days * 86_400_000).toISOString();
    const n = await this.store.purge(before).catch(() => 0);
    if (n)
      await this.audit.write({
        sessionId: "",
        event: "history_purge",
        rowCount: n,
        message: `older than ${days} days`,
      });
    return n;
  }

  /** Effective privacy mode (the stricter of user choice and policy). */
  get privacy(): PrivacyMode {
    return effectivePrivacy(this.config);
  }

  /** Row-level security for the current model, when the pack defines it and the policy enforces it. */
  private rowSecurity(): RowSecurity | undefined {
    const sec = this.pack?.security;
    if (!sec || !this.config.policy.enforceEntitlements) return undefined;
    return new RowSecurity(sec, this.model, this.config.dialect, this.ds.baseQualifier);
  }

  get rowSecurityActive(): boolean {
    return !!this.pack?.security && this.config.policy.enforceEntitlements;
  }

  /**
   * The entitlement keys of a user, looked up with the pack's trusted query (cached for 5 minutes).
   * Without row security every user sees everything.
   */
  async entitlements(userId: string | undefined): Promise<Entitlements> {
    const user = normaliseUser(userId);
    const sec = this.pack?.security;
    if (!sec || !this.config.policy.enforceEntitlements) return { userId: user, all: true, keys: [] };
    if (!user) throw new EntitlementError("No user identity: cannot decide which data you may see.");
    const hit = this.entitlementCache.get(user);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.ent;
    const rows = await this.ds.lookup(sec.entitlementsSql, { user_id: user });
    const keys = [...new Set(rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean))];
    const ent: Entitlements = { userId: user, all: keys.includes("*"), keys: keys.filter((k) => k !== "*") };
    this.entitlementCache.set(user, { ent, at: Date.now() });
    return ent;
  }

  private makeToolEnv(o: {
    sessionId: string;
    userId?: string;
    ent: Entitlements;
    security: RowSecurity | undefined;
    maxRows: number;
    jobs: QueryJobManager;
    limits?: Partial<AgentConfig["limits"]>;
  }): ToolEnv {
    const { security, ent } = o;
    return {
      config: { ...this.config, limits: { ...this.config.limits, ...o.limits, maxRows: o.maxRows } },
      ds: this.ds,
      model: this.model,
      jobs: o.jobs,
      audit: this.audit,
      policy: this.policy(),
      sessionId: o.sessionId,
      userId: o.userId,
      privacy: this.privacy,
      secure: (sql, tables) => (security ? security.apply(sql, tables, ent) : sql),
      securedTables: new Set(security ? Object.keys(security.config.tables) : []),
      maskedColumns: security?.maskedColumns() ?? new Map(),
    };
  }

  /**
   * Tool environment for an external assistant (MCP server): the same guardrails, row security, privacy mode
   * and audit as the built-in agent loop. Throws EntitlementError if the user may not see any data.
   */
  async externalToolEnv(o: {
    sessionId: string;
    userId?: string;
    jobs: QueryJobManager;
    limits?: Partial<AgentConfig["limits"]>;
  }): Promise<ToolEnv> {
    const ent = await this.entitlements(o.userId);
    const security = this.rowSecurity();
    if (security && !ent.all && ent.keys.length === 0)
      throw new EntitlementError(`You are not entitled to any ${security.config.keyLabel}.`);
    return this.makeToolEnv({ ...o, ent, security, maxRows: this.config.limits.maxRows });
  }

  /** True when the conversation belongs to the user (always true without row security / for legacy rows). */
  private owns(conv: { userId?: string }, userId: string | undefined): boolean {
    if (!this.rowSecurityActive || !conv.userId) return true;
    return normaliseUser(conv.userId) === normaliseUser(userId);
  }

  /** The semantic model, reloaded automatically when the date changes ({{today}} templates). */
  get model(): SemanticModel {
    const today = todayIso(this.config);
    if (this.semantic.today !== today)
      this.semantic = SemanticModel.load(this.config.semanticModelPath, this.config.dialect, today);
    return this.semantic;
  }

  get providerName(): string {
    return this.provider.name;
  }

  private policy(): GuardPolicy {
    return {
      dialect: this.config.dialect,
      allowedTables: new Set(this.model.tables),
      tableNames: this.model.tableNames(),
      sensitiveColumns: this.model.sensitiveColumns(),
    };
  }

  /** Answer one business question. Never throws for business-level failures. */
  async ask(input: AgentRequest): Promise<AgentResponse> {
    const started = Date.now();
    const parsed = AgentRequest.safeParse(input);
    const rawQuestion = typeof input?.question === "string" ? input.question : "";
    if (!parsed.success) {
      return this.errorResponse(
        input?.sessionId ?? "",
        rawQuestion,
        "BAD_REQUEST",
        parsed.error.issues.map((i) => i.message).join("; "),
        started,
      );
    }
    const req = parsed.data;

    let ent: Entitlements;
    try {
      ent = await this.entitlements(req.userId);
    } catch (err) {
      await this.audit.write({
        sessionId: req.sessionId ?? "",
        userId: req.userId,
        event: "access_denied",
        question: req.question,
        message: (err as Error).message,
      });
      return this.errorResponse(
        req.sessionId ?? "",
        req.question,
        "ACCESS_DENIED",
        (err as Error).message,
        started,
      );
    }
    const security = this.rowSecurity();
    if (security && !ent.all && ent.keys.length === 0) {
      const msg = `You are not entitled to any ${security.config.keyLabel}. Ask your administrator for access.`;
      await this.audit.write({
        sessionId: req.sessionId ?? "",
        userId: req.userId,
        event: "access_denied",
        question: req.question,
        message: msg,
      });
      return this.errorResponse(req.sessionId ?? "", req.question, "ACCESS_DENIED", msg, started);
    }

    let conv: ConversationDetail | undefined;
    try {
      conv = req.sessionId ? await this.store.get(req.sessionId) : undefined;
      if (conv && !this.owns(conv, req.userId))
        return this.errorResponse(
          req.sessionId ?? "",
          req.question,
          "ACCESS_DENIED",
          "This conversation belongs to another user.",
          started,
        );
      conv ??= { ...(await this.store.create({ id: req.sessionId, userId: req.userId })), turns: [] };
    } catch (err) {
      return this.errorResponse(
        req.sessionId ?? "",
        req.question,
        "BAD_REQUEST",
        (err as Error).message,
        started,
      );
    }
    const today = todayIso(this.config);
    const maxRows = Math.min(req.options?.maxRows ?? this.config.limits.maxRows, this.config.limits.maxRows);
    const state = newTurnState();
    const env = this.makeToolEnv({
      sessionId: conv.id,
      userId: req.userId,
      ent,
      security,
      maxRows,
      jobs:
        maxRows === this.config.limits.maxRows
          ? this.jobs
          : new QueryJobManager(this.ds, { maxRows, timeoutMs: this.config.limits.queryTimeoutMs }),
    });

    await this.audit.write({
      sessionId: conv.id,
      userId: req.userId,
      event: "question",
      question: req.question,
      privacy: this.privacy,
    });

    const system = buildSystemPrompt(this.model, {
      today,
      maxRows,
      maxSqlAttempts: this.config.limits.maxSqlAttempts,
      role: this.pack?.role,
      domainNotes: this.pack?.domainNotes,
      privacy: this.privacy,
      rowSecurity: security ? { keyLabel: security.config.keyLabel } : undefined,
    });
    const modelStarted = Date.now();
    let text: string | undefined;
    let providerError: string | undefined;
    try {
      const out = await this.provider.run({
        system,
        history: historyFor(conv, this.privacy),
        question: req.question,
        tools: toolSpecs(),
        callTool: (name, args) => executeTool(name, args, env, state),
        shouldStop: () => !!state.final,
        maxSteps: this.config.limits.maxToolCalls + 4,
        timeoutMs: Math.max(this.config.limits.queryTimeoutMs * 3, 180_000),
      });
      text = out.text;
    } catch (err) {
      providerError = (err as Error).message;
    } finally {
      env.jobs.cancelAll();
    }
    const modelMs = Date.now() - modelStarted - state.dbMs;

    const response = this.assemble(req.question, conv.id, state, text, providerError, {
      totalMs: Date.now() - started,
      modelMs: Math.max(0, modelMs),
      dbMs: state.dbMs,
    });

    await this.store.appendTurn(conv.id, req.question, response).catch(() => undefined);
    await this.audit.write({
      sessionId: conv.id,
      userId: req.userId,
      event: response.status === "error" ? "error" : "answer",
      status: response.status,
      sql: response.sql,
      rowCount: response.rowCount,
      elapsedMs: response.timings.totalMs,
      message: response.error?.message,
    });
    return response;
  }

  private assemble(
    question: string,
    sessionId: string,
    state: TurnState,
    text: string | undefined,
    providerError: string | undefined,
    timings: AgentResponse["timings"],
  ): AgentResponse {
    const final = state.final;
    const succeeded = state.jobs.filter((j) => j.status === "SUCCEEDED");
    // Prefer the job the model cited; otherwise fall back to the last successful one.
    const job =
      (final?.jobId ? state.jobs.find((j) => j.id === final.jobId) : undefined) ??
      (final?.status === "answered" ? succeeded.at(-1) : undefined);
    const fallbackJob = !final && succeeded.length ? succeeded.at(-1) : undefined;
    const used = job ?? fallbackJob;

    const result = used?.status === "SUCCEEDED" ? used.result : undefined;
    const columns = result ? describeColumns(result.columns, result.rows, this.model) : [];
    const base = {
      sessionId,
      question,
      sql: used?.sql,
      columns,
      rows: result?.rows ?? [],
      rowCount: result?.rowCount ?? 0,
      truncated: result?.truncated ?? false,
      job: used ? this.jobs.info(used) : undefined,
      toolTrace: state.trace,
      timings,
    };

    if (final) {
      const definitionsUsed = (final.definitionsUsed ?? [])
        .map((name) => {
          const m =
            this.model.data.metrics.find((x) => x.name === name) ??
            this.model.data.filters.find((x) => x.name === name);
          return m ? { term: m.label, definition: m.description.trim() } : undefined;
        })
        .filter((d): d is { term: string; definition: string } => !!d);
      return {
        ...base,
        status: final.status,
        summary: final.summary,
        reportDefinition:
          final.status === "answered" && result
            ? buildReportDefinition(question, columns, final.report)
            : undefined,
        definitionsUsed,
        assumptions: final.assumptions ?? [],
      };
    }

    if (fallbackJob && result) {
      // The model ran a query but never called submit_answer: keep the data. If it wrote no text, use a
      // neutral summary (never invent numbers).
      const summary = text?.trim() || `Here are the results for: ${question.replace(/\?$/, "")}.`;
      return {
        ...base,
        status: "answered",
        summary,
        reportDefinition: buildReportDefinition(question, columns, undefined),
        definitionsUsed: [],
        assumptions: text?.trim()
          ? []
          : ["The summary was generated automatically from the last query result."],
      };
    }

    const code: ErrorCode = providerError
      ? "MODEL_ERROR"
      : state.toolCalls >= this.config.limits.maxToolCalls
        ? "TOOL_LIMIT"
        : "MODEL_ERROR";
    const message = providerError ?? (text?.trim() || "The agent did not produce an answer.");
    return {
      ...base,
      status: "error",
      summary:
        code === "MODEL_ERROR" && providerError
          ? `Sorry, the AI model could not be reached: ${providerError}`
          : "Sorry, I could not complete this question. Please rephrase it or narrow it down.",
      definitionsUsed: [],
      assumptions: [],
      error: { code, message },
    };
  }

  private errorResponse(
    sessionId: string,
    question: string,
    code: ErrorCode,
    message: string,
    started: number,
  ): AgentResponse {
    return {
      status: "error",
      sessionId,
      question,
      summary: message,
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
      definitionsUsed: [],
      assumptions: [],
      toolTrace: [],
      timings: { totalMs: Date.now() - started, modelMs: 0, dbMs: 0 },
      error: { code, message },
    };
  }

  // ------------------------------------------------------------------ conversation history

  /** Conversations, newest first (pinned on top). Supports search over titles, questions and answers. */
  listConversations(opts?: ListConversationsOptions): Promise<ConversationSummary[]> {
    if (this.rowSecurityActive && !opts?.userId) return Promise.resolve([]);
    return this.store.list(opts);
  }

  /** A conversation with every turn (question + the full response that was shown). */
  async getConversation(id: string, userId?: string): Promise<ConversationDetail | undefined> {
    const conv = await this.store.get(id);
    return conv && this.owns(conv, userId) ? conv : undefined;
  }

  /** Start an empty conversation (e.g. the app's "New chat" button). */
  newConversation(userId?: string, title?: string): Promise<ConversationSummary> {
    return this.store.create({ userId, title });
  }

  async renameConversation(id: string, title: string, userId?: string): Promise<boolean> {
    return (await this.getConversation(id, userId)) ? this.store.rename(id, title) : false;
  }

  async pinConversation(id: string, pinned = true, userId?: string): Promise<boolean> {
    return (await this.getConversation(id, userId)) ? this.store.setPinned(id, pinned) : false;
  }

  async deleteConversation(id: string, userId?: string): Promise<boolean> {
    if (!(await this.getConversation(id, userId))) return false;
    const ok = await this.store.delete(id);
    if (ok) await this.audit.write({ sessionId: id, userId, event: "history_delete" });
    return ok;
  }

  /** Delete all of a user's conversations ("Clear history"). */
  async clearHistory(userId?: string): Promise<number> {
    const n = await this.store.clear(this.rowSecurityActive ? (userId ?? "") : userId);
    await this.audit.write({ sessionId: "", userId, event: "history_clear", rowCount: n });
    return n;
  }

  /** Record a download in the audit log (called by apps after writing the file). */
  async recordExport(e: {
    sessionId: string;
    userId?: string;
    format: string;
    rowCount: number;
    file?: string;
    sql?: string;
  }): Promise<void> {
    await this.audit.write({ event: "export", ...e });
  }

  /**
   * Re-run SQL from an earlier answer (refresh a report, or fetch all rows for an export).
   * Goes through the same guardrails and row security as the model's queries.
   */
  async rerun(
    sql: string,
    opts: { maxRows?: number; userId?: string; sessionId?: string } = {},
  ): Promise<QueryResult> {
    const g = checkSql(sql, this.policy());
    if (!g.ok) throw new Error(`SQL rejected: ${g.issues.join("; ")}`);
    const security = this.rowSecurity();
    const ent = await this.entitlements(opts.userId);
    const exec = security ? security.apply(g.sql, g.tables, ent) : g.sql;
    await this.audit.write({
      sessionId: opts.sessionId ?? "",
      userId: opts.userId,
      event: "rerun",
      sql: g.sql,
    });
    return this.ds.execute(exec, {
      maxRows: Math.min(opts.maxRows ?? this.config.limits.maxRows, this.config.limits.maxRows),
      timeoutMs: this.config.limits.queryTimeoutMs,
    });
  }

  async close(): Promise<void> {
    this.jobs.cancelAll();
    await this.store.close().catch(() => undefined);
    await this.provider.close().catch(() => undefined);
    await this.ds.close().catch(() => undefined);
  }
}

/**
 * Conversation context for the model, like a chat app: older turns as a one-line digest, recent turns in
 * full (answer, SQL, result shape and first rows) so follow-ups such as "compare that with August" or
 * "only for the East region" can build on the previous query.
 */
export function historyFor(conv: ConversationDetail, privacy: PrivacyMode = "full"): ChatTurn[] {
  const out: ChatTurn[] = [];
  const turns = conv.turns;
  const older = turns.slice(Math.max(0, turns.length - DETAILED_TURNS - DIGEST_TURNS), -DETAILED_TURNS);
  if (older.length) {
    const digest = older.map((t) => `- Q: ${t.question} → ${firstSentence(t.response.summary)}`).join("\n");
    out.push({ role: "user", content: `(Earlier in this conversation)\n${digest}` });
    out.push({ role: "assistant", content: "Noted — I have the earlier context." });
  }
  for (const t of turns.slice(-DETAILED_TURNS)) {
    const r = t.response;
    out.push({ role: "user", content: t.question });
    const parts = [`[${r.status}] ${r.summary}`];
    if (r.assumptions.length) parts.push(`[Assumptions] ${r.assumptions.join("; ")}`);
    if (r.sql) parts.push(`[SQL used]\n${r.sql}`);
    if (r.columns.length)
      parts.push(`[Result columns] ${r.columns.map((c) => c.name).join(", ")} (${r.rowCount} rows)`);
    if (r.rows.length && privacy === "full") parts.push(`[First rows] ${JSON.stringify(r.rows.slice(0, 5))}`);
    out.push({ role: "assistant", content: parts.join("\n") });
  }
  return out;
}

function firstSentence(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  const m = /^(.{8,200}?[.!?])(\s|$)/.exec(s);
  return m ? m[1]! : s.slice(0, 200);
}

/** Convenience factory. */
export const createDataAgent = (opts?: DataAgentOptions) => DataAgent.create(opts);
