/**
 * MCP server: makes an AskSafe agent available to AI assistants (Claude Desktop, Claude Code,
 * GitHub Copilot Chat, Cursor, …) or any other MCP client.
 *
 * Two ways to use it:
 *  1. ask_data_agent: the full agent answers a business question (uses the configured model provider,
 *     keeps conversation history, returns summary + data + report).
 *  2. The guarded building blocks (search_business_terms, describe_table, run_query, ...): the assistant
 *     in your editor does the reasoning itself, and every query still goes through the same guardrails
 *     (read-only, approved tables, no sensitive columns, row limits, timeouts, audit log).
 *
 * stdout is the MCP protocol channel; never write anything else to it.
 */
import os from "node:os";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  AGENT_TOOLS,
  computePeriods,
  DataAgent,
  describeColumns,
  DIALECT_SUMMARY,
  executeTool,
  exportReport,
  fileNameFor,
  newTurnState,
  QueryJobManager,
  todayIso,
  type AgentConfig,
  type AgentPack,
  type ReportFileFormat,
} from "@asksafe/core";

const text = (value: unknown) => ({
  content: [
    { type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
  ],
});

export interface McpServerOptions {
  /** Settings from the project file (database, AI provider, policy, …). */
  config?: Partial<AgentConfig>;
  /** Server version reported to clients. */
  version?: string;
}

export async function startMcpServer(pack: AgentPack, opts: McpServerOptions = {}): Promise<void> {
  const agent = await DataAgent.create({ pack, config: opts.config });
  const config = agent.config;
  const ds = agent.ds;
  const exportDir = process.env.AGENT_EXPORT_DIR
    ? path.resolve(process.env.AGENT_EXPORT_DIR)
    : path.join(config.dataDir, "exports");
  const today = () => todayIso(config);
  const jobs = new QueryJobManager(ds, {
    maxRows: config.limits.maxRows,
    timeoutMs: config.limits.queryTimeoutMs,
  });
  // Identity: the OS login. AGENT_USER may override it only when the policy allows (testing).
  const userId =
    config.policy.allowIdentityOverride && process.env.AGENT_USER
      ? process.env.AGENT_USER
      : os.userInfo().username;
  const sessionId = `mcp-${process.pid}`;
  const state = newTurnState();
  // The editor's assistant may iterate more than the built-in agent loop allows.
  const env = () =>
    agent.externalToolEnv({
      sessionId,
      userId,
      jobs,
      limits: { maxToolCalls: Number.MAX_SAFE_INTEGER, maxSqlAttempts: 1_000 },
    });

  const server = new McpServer(
    { name: pack.id, version: opts.version ?? "0.1.0" },
    {
      instructions:
        `${pack.productName}: ${pack.tagline} ` +
        "For a complete answer in one step call ask_data_agent. To reason yourself: call get_business_context first " +
        "(dates, dialect rules, approved metrics), then search_business_terms, describe_table, and run_query. " +
        "Always use the approved metric formulas and required filters; never invent numbers; data is read-only " +
        "and limited to what the signed-in user is entitled to.",
    },
  );

  // ------------------------------------------------------------------ context
  server.registerTool(
    "get_business_context",
    {
      title: "Business context",
      description:
        "Today's date, exact date ranges for relative periods (last month, this quarter, YTD...), SQL dialect rules and the overview of approved tables, metrics and filters. Call this first.",
      inputSchema: {},
    },
    async () => {
      const m = agent.model;
      return text({
        product: pack.productName,
        domainRules: pack.domainNotes,
        privacyMode: agent.privacy,
        today: today(),
        dialect: config.dialect,
        periods: computePeriods(today()),
        dialectRules: DIALECT_SUMMARY[config.dialect],
        semanticModel: m.summary(),
      });
    },
  );

  // ------------------------------------------------------------------ guarded building blocks
  for (const tool of AGENT_TOOLS) {
    if (tool.name === "submit_answer") continue; // only meaningful inside the built-in agent loop
    const shape = (tool.schema as unknown as z.ZodObject<z.ZodRawShape>).shape ?? {};
    server.registerTool(
      tool.name,
      { title: tool.name, description: tool.description, inputSchema: shape },
      async (args) => {
        state.failedSqlAttempts = 0;
        state.final = undefined;
        try {
          return text(await executeTool(tool.name, args, await env(), state));
        } catch (err) {
          return text({ error: (err as Error).message });
        }
      },
    );
  }

  // ------------------------------------------------------------------ full agent
  server.registerTool(
    "ask_data_agent",
    {
      title: "Ask the Data Agent",
      description:
        "Ask a business question in plain language. The Data Agent finds the data, runs safe read-only SQL and returns a business summary, the result rows, the SQL, assumptions and a report definition. Pass sessionId from a previous answer for follow-up questions.",
      inputSchema: {
        question: z.string().min(1).describe("The business question."),
        sessionId: z.string().optional().describe("Conversation id from a previous answer, for follow-ups."),
      },
    },
    async ({ question, sessionId: sid }) => {
      const res = await agent.ask({ question, sessionId: sid, userId });
      return text({
        status: res.status,
        summary: res.summary,
        sessionId: res.sessionId,
        sql: res.sql,
        rowCount: res.rowCount,
        truncated: res.truncated,
        columns: res.columns,
        rows: agent.privacy === "full" ? res.rows.slice(0, 50) : undefined,
        assumptions: res.assumptions,
        definitionsUsed: res.definitionsUsed,
        report: res.reportDefinition,
        error: res.error,
      });
    },
  );

  server.registerTool(
    "list_conversations",
    {
      title: "List conversations",
      description: "Saved Data Agent conversations (newest first), optionally filtered by text.",
      inputSchema: { search: z.string().optional(), limit: z.number().int().positive().max(100).optional() },
    },
    async ({ search, limit }) => text(await agent.listConversations({ userId, search, limit: limit ?? 20 })),
  );

  // ------------------------------------------------------------------ exports
  server.registerTool(
    "export_report",
    {
      title: "Export report",
      description:
        "Run a read-only SQL query (same guardrails and access rules) and save the full result as an Excel, CSV or printable HTML report in the exports folder. Returns the file path.",
      inputSchema: {
        sql: z.string().min(1),
        title: z.string().min(1),
        format: z.enum(["xlsx", "csv", "html"]).default("xlsx"),
        summary: z.string().optional().describe("Short business summary shown at the top of the report."),
      },
    },
    async ({ sql, title, format, summary }) => {
      const allowed = config.policy.exportFormats;
      if (!(allowed.includes(format) || (format === "html" && allowed.includes("pdf"))))
        return text({ ok: false, error: `Downloads as ${format} are disabled by the security policy.` });
      let r;
      try {
        r = await agent.rerun(sql, { userId, sessionId });
      } catch (err) {
        return text({ ok: false, error: (err as Error).message });
      }
      const columns = describeColumns(r.columns, r.rows, agent.model);
      const input = {
        question: title,
        summary: summary ?? title,
        columns,
        rows: r.rows,
        sql,
        classification: config.policy.classification,
        csvLabelLine: config.policy.csvLabelLine,
        product: pack.productName,
        preparedBy: userId,
        reportDefinition: {
          title,
          columns: columns.map((c) => ({ key: c.name, label: c.label, format: c.format, visible: true })),
          exportFormats: ["xlsx", "csv", "pdf"] as ("xlsx" | "csv" | "pdf")[],
        },
      };
      mkdirSync(exportDir, { recursive: true });
      const file = path.join(exportDir, fileNameFor(input, format as ReportFileFormat));
      await exportReport(input, format as ReportFileFormat, file);
      await agent.recordExport({ sessionId, userId, format, rowCount: r.rowCount, file, sql });
      return text({ ok: true, file, rows: r.rowCount, truncated: r.truncated });
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    jobs.cancelAll();
    await agent.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
}
