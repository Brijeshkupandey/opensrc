/**
 * How the UI talks to AskSafe. `createRestClient` talks to `asksafe serve` / @asksafe/server;
 * hosts with their own transport (for example a desktop app) can implement AskSafeClient directly.
 */
import type {
  AgentResponse,
  ConversationDetail,
  ConversationSummary,
  ReportDefinition,
} from "@asksafe/core/contracts";

export type DownloadFormat = "xlsx" | "csv" | "html";

export interface ServerInfo {
  product: string;
  tagline: string;
  starters: string[];
  user: string;
  /** What the caller may see, e.g. "region: 2, 3" or "all". */
  access: string;
  privacy: "full" | "summary" | "metadata";
  classification: string;
  showSql: boolean;
  exportFormats: string[];
  dialect: string;
}

export interface ExportRequest {
  response: AgentResponse;
  seq: number;
  report: ReportDefinition;
  format: DownloadFormat;
  /** Re-run the query to include every row (up to the policy maximum), not only the rows shown. */
  allRows: boolean;
}

export interface ExportResult {
  saved: boolean;
  rows?: number;
  fileName?: string;
  error?: string;
}

export interface AskSafeClient {
  info(): Promise<ServerInfo>;
  ask(input: { question: string; sessionId?: string }): Promise<AgentResponse>;
  /** Stop the question in progress (best effort). */
  cancel?(): Promise<void>;
  listConversations(opts?: { search?: string }): Promise<ConversationSummary[]>;
  getConversation(id: string): Promise<ConversationDetail | undefined>;
  renameConversation(id: string, title: string): Promise<void>;
  pinConversation(id: string, pinned: boolean): Promise<void>;
  deleteConversation(id: string): Promise<void>;
  exportReport(req: ExportRequest): Promise<ExportResult>;
}

export interface RestClientOptions {
  /** Base URL of the API, e.g. "" (same origin) or "https://asksafe.example.com". */
  baseUrl?: string;
  /** Bearer token for JWT identity (called before every request). */
  getToken?: () => string | undefined | Promise<string | undefined>;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Save a downloaded file (default: browser download). */
  saveFile?: (blob: Blob, fileName: string) => void | Promise<void>;
}

export class AskSafeApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AskSafeApiError";
  }
}

function browserSave(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function createRestClient(opts: RestClientOptions = {}): AskSafeClient {
  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  let inflight: AbortController | undefined;

  const request = async (
    method: string,
    url: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const token = await opts.getToken?.();
    const res = await doFetch(`${base}${url}`, {
      method,
      signal,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...opts.headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        message = ((await res.json()) as { error?: string }).error ?? message;
      } catch {
        // keep the generic message
      }
      throw new AskSafeApiError(res.status, message);
    }
    return res;
  };
  const json = async <T>(method: string, url: string, body?: unknown, signal?: AbortSignal) =>
    (await (await request(method, url, body, signal)).json()) as T;
  const id = (x: string) => encodeURIComponent(x);

  return {
    info: () => json<ServerInfo>("GET", "/api/info"),
    async ask(input) {
      inflight = new AbortController();
      try {
        return await json<AgentResponse>("POST", "/api/ask", input, inflight.signal);
      } finally {
        inflight = undefined;
      }
    },
    async cancel() {
      inflight?.abort();
    },
    listConversations: (o) =>
      json<ConversationSummary[]>(
        "GET",
        `/api/conversations${o?.search ? `?search=${encodeURIComponent(o.search)}` : ""}`,
      ),
    async getConversation(cid) {
      try {
        return await json<ConversationDetail>("GET", `/api/conversations/${id(cid)}`);
      } catch (err) {
        if (err instanceof AskSafeApiError && err.status === 404) return undefined;
        throw err;
      }
    },
    async renameConversation(cid, title) {
      await request("PATCH", `/api/conversations/${id(cid)}`, { title });
    },
    async pinConversation(cid, pinned) {
      await request("PATCH", `/api/conversations/${id(cid)}`, { pinned });
    },
    async deleteConversation(cid) {
      await request("DELETE", `/api/conversations/${id(cid)}`);
    },
    async exportReport(req) {
      try {
        const res = await request("POST", "/api/export", {
          sessionId: req.response.sessionId,
          seq: req.seq,
          format: req.format,
          allRows: req.allRows,
          report: req.report,
        });
        const disposition = res.headers.get("content-disposition") ?? "";
        const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `report.${req.format}`;
        const rows = Number(res.headers.get("x-asksafe-rows") ?? NaN);
        await (opts.saveFile ?? browserSave)(await res.blob(), fileName);
        return { saved: true, fileName, rows: Number.isFinite(rows) ? rows : undefined };
      } catch (err) {
        return { saved: false, error: (err as Error).message };
      }
    },
  };
}
