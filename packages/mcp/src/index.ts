/**
 * @asksafe/mcp — Model Context Protocol server for AskSafe.
 *
 * Gives AI assistants guarded, read-only access to a database: either the full agent (ask_data_agent)
 * or the building blocks (search_business_terms, describe_table, run_query, export_report, …).
 * Every query passes the same SQL guard, row security, privacy filter and audit log.
 */
export { startMcpServer, type McpServerOptions } from "./server.js";
