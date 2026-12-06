#!/usr/bin/env node
// Starts the MCP server for the core test fixture pack (used by mcp.test.ts).
import { register } from "tsx/esm/api";

process.removeAllListeners("warning");
register();
const { salesPack } = await import(new URL("../../core/test/fixtures/sales/pack.ts", import.meta.url).href);
const { startMcpServer } = await import(new URL("../src/server.ts", import.meta.url).href);
await startMcpServer(salesPack);
