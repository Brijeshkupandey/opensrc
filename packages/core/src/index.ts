/**
 * @asksafe/core — the read-only, guarded data agent engine. What it knows about your data comes from a pack.
 *
 *   const pack = await loadPack("./packs/sales");
 *   const agent = await createDataAgent({ pack });
 *   const res = await agent.ask({ question: "Which regions grew revenue last quarter?", userId: "jsmith" });
 */
export { DataAgent, createDataAgent, historyFor, type DataAgentOptions } from "./agent.js";
export {
  loadConfig,
  loadEnvFile,
  dialectFor,
  DIALECTS,
  type DatabaseConfig,
  type LlmConfig,
  todayIso,
  effectivePrivacy,
  PACKAGE_ROOT,
  type AgentConfig,
  type Dialect,
  type LoadConfigOptions,
} from "./config.js";
export * from "./pack.js";
export * from "./project.js";
export * from "./policy.js";
export {
  RowSecurity,
  EntitlementError,
  normaliseUser,
  quoteKeys,
  type Entitlements,
} from "./security/row-security.js";
export { resultForModel, columnStats, type ColumnStats } from "./security/privacy.js";
export * from "./datasource/index.js";
export {
  SemanticModel,
  SemanticModelSchema,
  validateModelAgainstDatabase,
  type SemanticModelData,
} from "./semantic/model.js";
export {
  draftVocabulary,
  vocabularyYaml,
  humanize,
  isSensitiveName,
  type DraftOptions,
  type DraftResult,
} from "./semantic/draft.js";
export { checkSql, type GuardPolicy, type GuardResult } from "./guardrails/sql-guard.js";
export { QueryJobManager } from "./jobs/job-manager.js";
export {
  FileAuditLog,
  MemoryAuditLog,
  verifyAuditFile,
  verifyAuditFolder,
  type AuditLog,
  type AuditEvent,
  type AuditVerifyResult,
} from "./audit/audit-log.js";
export {
  SqliteConversationStore,
  MemoryConversationStore,
  titleFromQuestion,
  HISTORY_ROW_LIMIT,
  type ConversationStore,
} from "./memory/conversation-store.js";
export * from "./llm/index.js";
export { AGENT_TOOLS, toolSpecs } from "./tools/index.js";
export * from "./contracts.js";
export * from "./report/export.js";
export { computePeriods, periodVariables, fillTemplate } from "./skill/periods.js";
export {
  buildSystemPrompt,
  DIALECT_RULES,
  DIALECT_SUMMARY,
  type PromptOptions,
} from "./skill/system-prompt.js";
export * as seedKit from "./dev/seed-kit.js";
export { runEval } from "./eval/runner.js";
export { compareResults, type CompareMode } from "./eval/scorer.js";
export { executeTool, newTurnState, type ToolEnv, type TurnState } from "./tools/index.js";
export * from "./format.js";
export { describeColumns, buildReportDefinition } from "./result/shape.js";
