/**
 * The tools the model may call. Defined once with Zod; adapted to each model provider.
 * The model can ONLY act through these tools — every safety rule is enforced here, in code.
 */
import { z } from "zod";
import type { ToolTraceEntry } from "../contracts.js";
import type { AgentConfig } from "../config.js";
import type { DataSource } from "../datasource/types.js";
import type { SemanticModel } from "../semantic/model.js";
import { checkSql, type GuardPolicy } from "../guardrails/sql-guard.js";
import type { QueryJob, QueryJobManager } from "../jobs/job-manager.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { ProviderToolSpec } from "../llm/types.js";
import type { PrivacyMode } from "../policy.js";
import { resultForModel } from "../security/privacy.js";

// ---------------------------------------------------------------------------
// Per-question state
// ---------------------------------------------------------------------------

export const SubmitAnswerArgs = z.object({
  status: z.enum(["answered", "clarification_needed", "refused"]),
  summary: z
    .string()
    .min(1)
    .describe("Business-friendly answer, clarifying question, or refusal explanation."),
  jobId: z
    .string()
    .optional()
    .describe("Job id of the query whose result answers the question (required when answered)."),
  assumptions: z.array(z.string()).optional().describe("Assumptions made, e.g. the exact period used."),
  definitionsUsed: z
    .array(z.string())
    .optional()
    .describe("Names of semantic-model metrics/filters used, e.g. ['revenue']."),
  report: z
    .object({
      title: z.string(),
      description: z.string().optional(),
      chart: z
        .object({
          type: z.enum(["bar", "line", "pie", "area", "table"]),
          x: z.string(),
          y: z.array(z.string()).min(1),
          series: z.string().optional(),
        })
        .optional(),
      sort: z.array(z.object({ key: z.string(), direction: z.enum(["asc", "desc"]) })).optional(),
    })
    .optional(),
});
export type SubmitAnswerArgs = z.infer<typeof SubmitAnswerArgs>;

export interface TurnState {
  toolCalls: number;
  failedSqlAttempts: number;
  jobs: QueryJob[];
  final?: SubmitAnswerArgs;
  trace: ToolTraceEntry[];
  dbMs: number;
}

export function newTurnState(): TurnState {
  return { toolCalls: 0, failedSqlAttempts: 0, jobs: [], trace: [], dbMs: 0 };
}

export interface ToolEnv {
  config: AgentConfig;
  ds: DataSource;
  model: SemanticModel;
  jobs: QueryJobManager;
  audit: AuditLog;
  policy: GuardPolicy;
  sessionId: string;
  userId?: string;
  /** What the model may see of results. */
  privacy: PrivacyMode;
  /**
   * Apply row-level security / masking to a guard-approved query (identity when the pack has none).
   * Throws EntitlementError when the user may not see the data.
   */
  secure(sql: string, tables: string[]): string;
  /** Tables restricted by row security (upper case). */
  securedTables: Set<string>;
  /** TABLE -> masked columns (upper case). */
  maskedColumns: Map<string, Set<string>>;
}

interface AgentTool<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  terminal?: boolean;
  run(args: z.infer<S>, env: ToolEnv, state: TurnState): Promise<unknown>;
}

const defineAgentTool = <S extends z.ZodType>(t: AgentTool<S>) => t;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function previewJob(job: QueryJob, env: ToolEnv) {
  const base = {
    jobId: job.id,
    status: job.status,
    elapsedMs: (job.finishedAt ?? Date.now()) - job.submittedAt,
  };
  if (job.status === "SUCCEEDED" && job.result)
    return { ...base, ...resultForModel(job.result, env.privacy, env.config.limits.modelResultRows) };
  if (job.status === "RUNNING")
    return { ...base, note: "Still running. Call get_query_status with this jobId." };
  return { ...base, error: job.error?.message };
}

/** Guard + row security. Returns the SQL to show and the SQL to execute, or the reasons it is not allowed. */
function prepare(
  sql: string,
  env: ToolEnv,
):
  | { ok: true; sql: string; execSql: string; tables: string[] }
  | { ok: false; stage: string; issues: string[] } {
  const g = checkSql(sql, env.policy);
  if (!g.ok) return { ok: false, stage: "guardrails", issues: g.issues };
  try {
    return { ok: true, sql: g.sql, execSql: env.secure(g.sql, g.tables), tables: g.tables };
  } catch (err) {
    return { ok: false, stage: "entitlements", issues: [(err as Error).message] };
  }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const searchBusinessTerms = defineAgentTool({
  name: "search_business_terms",
  description:
    "Search the approved semantic model for metrics, business filters, tables and columns that match business words " +
    "(e.g. 'revenue by region', 'late deliveries'). Always call this first. Returns exact approved SQL expressions.",
  schema: z.object({ query: z.string().min(1).describe("Business words from the question.") }),
  async run({ query }, env) {
    const hits = env.model.search(query, 12);
    return {
      hits,
      hint: hits.length
        ? "Use metric/filter expressions exactly as given, including requiredFilters."
        : "No matches. Try other words or call list_tables.",
    };
  },
});

const listTables = defineAgentTool({
  name: "list_tables",
  description: "List the approved tables with business descriptions.",
  schema: z.object({}),
  async run(_args, env) {
    return {
      tables: env.model.data.entities.map((e) => ({
        table: e.table,
        label: e.label,
        description: e.description.trim(),
      })),
    };
  },
});

const describeTable = defineAgentTool({
  name: "describe_table",
  description:
    "Describe an approved table: columns with business meaning, types, keys, foreign keys and example values for categorical columns.",
  schema: z.object({ table: z.string().min(1) }),
  async run({ table }, env) {
    const entity = env.model.entity(table);
    if (!entity)
      return {
        error: `Table "${table}" is not in the approved data model.`,
        approvedTables: env.model.tables,
      };
    const info = await env.ds.describeTable(entity.table);
    if (!info) return { error: `Table "${entity.table}" is not visible in the database.` };
    const dbCols = new Map(info.columns.map((c) => [c.name.toUpperCase(), c]));
    const columns = [];
    for (const c of entity.columns) {
      const db = dbCols.get(c.name.toUpperCase());
      if (c.sensitive) {
        columns.push({
          name: c.name,
          label: c.label,
          sensitive: true,
          note: "Sensitive — not available for queries.",
        });
        continue;
      }
      const masked = env.maskedColumns.get(entity.table.toUpperCase())?.has(c.name.toUpperCase());
      const col: Record<string, unknown> = {
        name: c.name,
        label: c.label,
        description: c.description,
        type: db?.dbType,
        primaryKey: db?.isPrimaryKey || undefined,
        synonyms: c.synonyms.length ? c.synonyms : undefined,
        masked: masked ? "Values are masked (e.g. ****1234); do not filter on this column." : undefined,
      };
      if (c.categorical && !masked && env.privacy !== "metadata")
        col.exampleValues = await sampleValues(entity.table, c.name, env).catch(() => undefined);
      columns.push(col);
    }
    return {
      table: entity.table,
      label: entity.label,
      description: entity.description.trim(),
      columns,
      foreignKeys: info.foreignKeys.map(
        (f) => `${f.fromTable}.${f.fromColumn} -> ${f.toTable}.${f.toColumn}`,
      ),
    };
  },
});

/** Example values of a categorical column, read through row security when the table is restricted. */
async function sampleValues(table: string, column: string, env: ToolEnv): Promise<unknown[]> {
  if (!env.securedTables.has(table.toUpperCase())) return env.ds.sampleValues(table, column, 12);
  const d = env.config.dialect;
  const sql =
    d === "sqlserver"
      ? `SELECT DISTINCT TOP 12 ${column} AS V FROM ${table} WHERE ${column} IS NOT NULL ORDER BY 1`
      : `SELECT DISTINCT ${column} AS V FROM ${table} WHERE ${column} IS NOT NULL ORDER BY 1 ${d === "oracle" ? "FETCH FIRST 12 ROWS ONLY" : "LIMIT 12"}`;
  const r = await env.ds.execute(env.secure(sql, [table.toUpperCase()]), { maxRows: 12, timeoutMs: 15_000 });
  return r.rows.map((x) => x.V ?? x.v);
}

const getRelationships = defineAgentTool({
  name: "get_relationships",
  description: "Approved join paths between tables. Optionally filter to the given tables.",
  schema: z.object({ tables: z.array(z.string()).optional() }),
  async run({ tables }, env) {
    return { joins: env.model.relationshipsFor(tables).map((r) => `${r.from} = ${r.to}`) };
  },
});

const validateSqlTool = defineAgentTool({
  name: "validate_sql",
  description: "Check a SQL query against the safety rules and compile it, without running it.",
  schema: z.object({ sql: z.string().min(1) }),
  async run({ sql }, env) {
    const p = prepare(sql, env);
    if (!p.ok) return { ok: false, stage: p.stage, issues: p.issues };
    const c = await env.ds.compile(p.execSql);
    return c.ok ? { ok: true, tables: p.tables } : { ok: false, stage: "compile", error: c.error };
  },
});

const runQuery = defineAgentTool({
  name: "run_query",
  description:
    "Validate and run ONE read-only SQL query as a job. Waits for the result (up to ~25 s); long queries return status RUNNING " +
    "with a jobId for get_query_status. Returns columns, row count and the first rows.",
  schema: z.object({
    sql: z.string().min(1).describe("A single SELECT or WITH query in the configured dialect."),
    purpose: z.string().optional().describe("One line: what this query answers."),
  }),
  async run({ sql }, env, state) {
    const max = env.config.limits.maxSqlAttempts;
    if (state.failedSqlAttempts >= max) {
      return {
        ok: false,
        error: `Reached ${max} failed SQL attempts. Call submit_answer now and explain what could not be answered.`,
      };
    }
    const g = prepare(sql, env);
    if (!g.ok) {
      state.failedSqlAttempts++;
      await env.audit.write({
        sessionId: env.sessionId,
        userId: env.userId,
        event: g.stage === "entitlements" ? "access_denied" : "sql_rejected",
        sql,
        issues: g.issues,
      });
      return {
        ok: false,
        stage: g.stage,
        issues: g.issues,
        attemptsLeft: max - state.failedSqlAttempts,
      };
    }
    const c = await env.ds.compile(g.execSql);
    if (!c.ok) {
      state.failedSqlAttempts++;
      return { ok: false, stage: "compile", error: c.error, attemptsLeft: max - state.failedSqlAttempts };
    }
    const job = env.jobs.submit(g.sql, { execSql: g.execSql });
    state.jobs.push(job);
    await env.jobs.wait(job.id, Math.min(env.config.limits.queryTimeoutMs, 25_000));
    if (job.finishedAt) state.dbMs += job.finishedAt - job.submittedAt;
    if (job.status === "FAILED") state.failedSqlAttempts++;
    await env.audit.write({
      sessionId: env.sessionId,
      userId: env.userId,
      event: "query",
      sql: g.sql,
      status: job.status,
      rowCount: job.result?.rowCount,
      elapsedMs: job.finishedAt ? job.finishedAt - job.submittedAt : undefined,
      message: job.error?.message,
    });
    return { ok: job.status === "SUCCEEDED" || job.status === "RUNNING", ...previewJob(job, env) };
  },
});

const getQueryStatus = defineAgentTool({
  name: "get_query_status",
  description: "Status of a query job. Waits up to 20 s for it to finish and returns the result when done.",
  schema: z.object({ jobId: z.string() }),
  async run({ jobId }, env, state) {
    const job = await env.jobs.wait(jobId, 20_000);
    if (!job || !state.jobs.includes(job)) return { error: `Unknown jobId ${jobId}` };
    if (job.finishedAt)
      state.dbMs = state.jobs.reduce((a, j) => a + ((j.finishedAt ?? j.submittedAt) - j.submittedAt), 0);
    return previewJob(job, env);
  },
});

const cancelQuery = defineAgentTool({
  name: "cancel_query",
  description: "Cancel a running query job.",
  schema: z.object({ jobId: z.string() }),
  async run({ jobId }, env, state) {
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job) return { error: `Unknown jobId ${jobId}` };
    env.jobs.cancel(jobId);
    await env.jobs.wait(jobId, 2_000);
    return { jobId, status: job.status };
  },
});

const submitAnswer = defineAgentTool({
  name: "submit_answer",
  description:
    "Submit the final answer. Call exactly once, at the end. status=answered requires the jobId of the successful query " +
    "that answers the question. Include a report definition with a suitable chart.",
  schema: SubmitAnswerArgs,
  terminal: true,
  async run(args, _env, state) {
    if (args.status === "answered") {
      const job = state.jobs.find((j) => j.id === args.jobId);
      if (!job)
        return { ok: false, error: "status 'answered' needs the jobId of a query you ran in this turn." };
      if (job.status !== "SUCCEEDED")
        return { ok: false, error: `Job ${job.id} is ${job.status}; answer from a successful query.` };
      const cols = new Set(job.result?.columns.map((c) => c.toUpperCase()));
      const bad = [
        args.report?.chart?.x,
        ...(args.report?.chart?.y ?? []),
        ...(args.report?.sort?.map((s) => s.key) ?? []),
      ]
        .filter((k): k is string => !!k)
        .filter((k) => !cols.has(k.toUpperCase()));
      if (bad.length)
        return {
          ok: false,
          error: `Report refers to unknown columns: ${bad.join(", ")}. Use the query's column names.`,
        };
    }
    state.final = args;
    return { ok: true, message: "Answer recorded. You are done — do not call any more tools." };
  },
});

export const AGENT_TOOLS = [
  searchBusinessTerms,
  listTables,
  describeTable,
  getRelationships,
  validateSqlTool,
  runQuery,
  getQueryStatus,
  cancelQuery,
  submitAnswer,
] as const;

/** Tool specs (JSON Schema) for model providers. */
export function toolSpecs(): ProviderToolSpec[] {
  return AGENT_TOOLS.map((t) => {
    const schema = z.toJSONSchema(t.schema, { target: "draft-7" }) as Record<string, unknown>;
    delete schema.$schema;
    return { name: t.name, description: t.description, parameters: schema, terminal: t.terminal };
  });
}

/** Execute a tool call from the model. Validates arguments, enforces the budget, records a trace. Never throws. */
export async function executeTool(
  name: string,
  rawArgs: unknown,
  env: ToolEnv,
  state: TurnState,
): Promise<string> {
  const started = Date.now();
  const tool = AGENT_TOOLS.find((t) => t.name === name);
  const record = (ok: boolean, note?: string) =>
    state.trace.push({ tool: name, ok, ms: Date.now() - started, note });

  if (!tool) {
    record(false, "unknown tool");
    return JSON.stringify({
      error: `Unknown tool ${name}. Available: ${AGENT_TOOLS.map((t) => t.name).join(", ")}`,
    });
  }
  state.toolCalls++;
  if (state.final) {
    record(false, "after final answer");
    return JSON.stringify({ error: "Final answer already submitted. Stop." });
  }
  if (state.toolCalls > env.config.limits.maxToolCalls && name !== "submit_answer") {
    record(false, "tool budget exceeded");
    return JSON.stringify({
      error: "Tool call budget exhausted. Call submit_answer now with what you have.",
    });
  }

  let args: unknown = rawArgs;
  if (typeof args === "string") {
    try {
      args = args.trim() ? JSON.parse(args) : {};
    } catch {
      record(false, "invalid JSON");
      return JSON.stringify({ error: "Arguments must be valid JSON." });
    }
  }
  const parsed = (tool.schema as z.ZodType).safeParse(args ?? {});
  if (!parsed.success) {
    record(false, "invalid arguments");
    return JSON.stringify({
      error: "Invalid arguments",
      issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    });
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (await tool.run(parsed.data as any, env, state)) as Record<string, unknown>;
    const ok = !(out && typeof out === "object" && (out.ok === false || "error" in out));
    record(ok);
    return JSON.stringify(out);
  } catch (err) {
    record(false, (err as Error).message);
    return JSON.stringify({ error: (err as Error).message });
  }
}
