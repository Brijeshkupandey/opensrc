/**
 * @asksafe/react — chat UI components for AskSafe.
 *
 *   import { AskSafeApp, createRestClient } from "@asksafe/react";
 *   import "@asksafe/react/styles.css";
 *   <AskSafeApp client={createRestClient({ baseUrl: "https://asksafe.example.com" })} />
 */
export { AskSafeApp, type AskSafeAppProps } from "./App";
export { AnswerCard } from "./components/AnswerCard";
export { ChatView } from "./components/ChatView";
export { ChartView, chartOption } from "./components/ChartView";
export { DataTable } from "./components/DataTable";
export { ReportBuilder } from "./components/ReportBuilder";
export { Sidebar } from "./components/Sidebar";
export {
  createRestClient,
  AskSafeApiError,
  type AskSafeClient,
  type DownloadFormat,
  type ExportRequest,
  type ExportResult,
  type RestClientOptions,
  type ServerInfo,
} from "./lib/client";
export { AskSafeProvider, DEFAULT_BRAND, useClient, useProduct, type ProductInfo } from "./lib/context";
export { formatValue, formatCompact } from "./lib/format";
