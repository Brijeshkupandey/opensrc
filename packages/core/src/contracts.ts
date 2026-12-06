/**
 * AskSafe contracts
 *
 * The typed contract between the agent and any client (CLI, REST server, MCP server, UI). Every schema is a Zod schema, so clients can validate at runtime as well as at compile time.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Columns and formats
// ---------------------------------------------------------------------------

export const ColumnType = z.enum(["string", "number", "date", "boolean"]);
export type ColumnType = z.infer<typeof ColumnType>;

export const ColumnFormat = z.enum(["text", "integer", "decimal", "currency", "percent", "date", "month"]);
export type ColumnFormat = z.infer<typeof ColumnFormat>;

export const ColumnMeta = z.object({
  name: z.string(),
  label: z.string(),
  type: ColumnType,
  format: ColumnFormat.optional(),
});
export type ColumnMeta = z.infer<typeof ColumnMeta>;

// ---------------------------------------------------------------------------
// Report definition (edited by the app's report builder, used for exports)
// ---------------------------------------------------------------------------

export const ChartType = z.enum(["bar", "line", "pie", "area", "table"]);
export type ChartType = z.infer<typeof ChartType>;

export const ExportFormat = z.enum(["xlsx", "csv", "pdf"]);
export type ExportFormat = z.infer<typeof ExportFormat>;

export const ReportColumn = z.object({
  key: z.string(),
  label: z.string(),
  format: ColumnFormat.optional(),
  visible: z.boolean().default(true),
});
export type ReportColumn = z.infer<typeof ReportColumn>;

export const ReportDefinition = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  columns: z.array(ReportColumn),
  sort: z.array(z.object({ key: z.string(), direction: z.enum(["asc", "desc"]) })).optional(),
  groupBy: z.array(z.string()).optional(),
  chart: z
    .object({
      type: ChartType,
      x: z.string(),
      y: z.array(z.string()).min(1),
      series: z.string().optional(),
    })
    .optional(),
  exportFormats: z.array(ExportFormat).default(["xlsx", "csv", "pdf"]),
});
export type ReportDefinition = z.infer<typeof ReportDefinition>;

// ---------------------------------------------------------------------------
// Query jobs
// ---------------------------------------------------------------------------

export const QueryJobStatus = z.enum(["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"]);
export type QueryJobStatus = z.infer<typeof QueryJobStatus>;

export const QueryJobInfo = z.object({
  jobId: z.string(),
  status: QueryJobStatus,
  elapsedMs: z.number(),
  rowCount: z.number().optional(),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
});
export type QueryJobInfo = z.infer<typeof QueryJobInfo>;

// ---------------------------------------------------------------------------
// Agent request / response
// ---------------------------------------------------------------------------

export const AgentRequest = z.object({
  question: z.string().trim().min(1).max(2000),
  sessionId: z.string().optional(),
  userId: z.string().optional(),
  options: z
    .object({
      maxRows: z.number().int().positive().optional(),
    })
    .optional(),
});
export type AgentRequest = z.infer<typeof AgentRequest>;

export const AgentStatus = z.enum(["answered", "clarification_needed", "refused", "error"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

export const ErrorCode = z.enum([
  "SQL_REJECTED",
  "SQL_INVALID",
  "QUERY_TIMEOUT",
  "QUERY_CANCELLED",
  "DB_ERROR",
  "MODEL_ERROR",
  "TOOL_LIMIT",
  "BAD_REQUEST",
  "ACCESS_DENIED",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const Definition = z.object({ term: z.string(), definition: z.string() });
export type Definition = z.infer<typeof Definition>;

export const ToolTraceEntry = z.object({
  tool: z.string(),
  ok: z.boolean(),
  ms: z.number(),
  note: z.string().optional(),
});
export type ToolTraceEntry = z.infer<typeof ToolTraceEntry>;

export const AgentResponse = z.object({
  status: AgentStatus,
  sessionId: z.string(),
  question: z.string(),
  summary: z.string(),
  sql: z.string().optional(),
  columns: z.array(ColumnMeta),
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number(),
  truncated: z.boolean(),
  reportDefinition: ReportDefinition.optional(),
  definitionsUsed: z.array(Definition),
  assumptions: z.array(z.string()),
  job: QueryJobInfo.optional(),
  toolTrace: z.array(ToolTraceEntry),
  timings: z.object({ totalMs: z.number(), modelMs: z.number(), dbMs: z.number() }),
  error: z.object({ code: ErrorCode, message: z.string() }).optional(),
});
export type AgentResponse = z.infer<typeof AgentResponse>;

// ---------------------------------------------------------------------------
// Conversation history (chat-style: list, resume, rename, delete, search)
// ---------------------------------------------------------------------------

export const ConversationSummary = z.object({
  id: z.string(),
  title: z.string(),
  userId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  turnCount: z.number(),
  lastQuestion: z.string().optional(),
  pinned: z.boolean(),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

export const ConversationTurn = z.object({
  seq: z.number(),
  at: z.string(),
  question: z.string(),
  /** The full response as shown to the user (rows capped for storage; `rowsStored` tells how many). */
  response: AgentResponse,
  rowsStored: z.number(),
});
export type ConversationTurn = z.infer<typeof ConversationTurn>;

export const ConversationDetail = ConversationSummary.extend({ turns: z.array(ConversationTurn) });
export type ConversationDetail = z.infer<typeof ConversationDetail>;

export const ListConversationsOptions = z.object({
  userId: z.string().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().max(500).optional(),
});
export type ListConversationsOptions = z.infer<typeof ListConversationsOptions>;
