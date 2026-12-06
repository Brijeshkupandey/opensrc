/**
 * AskSafe REST API (node:http, no framework).
 *
 *   GET    /api/health                       liveness (no identity needed)
 *   GET    /api/info                         product, starters, policy flags, the caller's access
 *   POST   /api/ask                          { question, sessionId? }  → AgentResponse
 *   GET    /api/conversations?search=        the caller's saved conversations
 *   GET    /api/conversations/:id            one conversation with its turns
 *   PATCH  /api/conversations/:id            { title?, pinned? }
 *   DELETE /api/conversations/:id
 *   POST   /api/export                       { sessionId, seq?, format: csv|xlsx|html, allRows? } → file
 *
 * Safety: the user always comes from the identity option, never from the request; bodies are JSON
 * and limited to 64 KB; every response is `no-store`; CORS is off unless origins are listed; asks are
 * rate-limited per user; errors never include stack traces.
 */
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import {
  DataAgent,
  fileNameFor,
  fromResponse,
  ReportDefinition,
  toCsv,
  toHtml,
  toXlsx,
  type AgentConfig,
  type AgentPack,
  type ExportInput,
  type ReportFileFormat,
} from "@asksafe/core";
import { describeIdentity, IdentityError, resolveIdentity, type IdentityOption } from "./identity.js";

export interface ServerOptions {
  pack: AgentPack;
  /** Settings from the project file (database, AI provider, policy, …). */
  config?: Partial<AgentConfig>;
  /** Use an existing agent instead of creating one (tests, embedding). */
  agent?: DataAgent;
  port?: number;
  host?: string;
  /** How the caller is identified (default "os-user": local single-user use). */
  identity?: IdentityOption;
  /** Browser origins allowed to call the API (CORS). Empty = same-origin only. */
  corsOrigins?: string[];
  /** Questions per user per minute (default 30). */
  askRateLimitPerMinute?: number;
  /** Folder with a built browser UI to serve at "/" (e.g. the asksafe CLI's web folder). */
  staticDir?: string;
}

export interface RunningServer {
  url: string;
  port: number;
  identity: string;
  agent: DataAgent;
  server: Server;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024;

const AskBody = z
  .object({
    question: z.string().trim().min(1).max(2000),
    sessionId: z.string().min(1).max(100).optional(),
    maxRows: z.number().int().positive().optional(),
  })
  .strict();
const PatchBody = z
  .object({ title: z.string().trim().min(1).max(200).optional(), pinned: z.boolean().optional() })
  .strict();
const ExportBody = z
  .object({
    sessionId: z.string().min(1).max(100),
    /** Turn number in the conversation (default: the latest answer). */
    seq: z.number().int().nonnegative().optional(),
    format: z.enum(["csv", "xlsx", "html"]),
    allRows: z.boolean().optional(),
    /** The report as customised in the UI (columns, order, chart); default: the answer's own. */
    report: ReportDefinition.optional(),
  })
  .strict();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const CONTENT_TYPES: Record<ReportFileFormat, string> = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  html: "text/html; charset=utf-8",
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(type))
    throw new HttpError(415, "Send JSON (Content-Type: application/json).");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success)
    throw new HttpError(
      400,
      r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  return r.data;
}

/** A small fixed-window rate limiter per user. */
class RateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();
  constructor(private readonly perMinute: number) {}
  take(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || now - h.windowStart >= 60_000) {
      this.hits.set(key, { windowStart: now, count: 1 });
      if (this.hits.size > 10_000) this.hits.clear();
      return true;
    }
    h.count++;
    return h.count <= this.perMinute;
  }
}

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

/** Serve a file of the built UI; unknown paths get index.html (single-page app). No directory traversal. */
async function serveStatic(dir: string, pathname: string, res: ServerResponse): Promise<void> {
  const root = path.resolve(dir);
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, "Bad path.");
  }
  let file = path.resolve(root, `.${path.posix.normalize(rel)}`);
  if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(404, "Not found.");
  const st = await stat(file).catch(() => undefined);
  if (!st?.isFile()) file = path.join(root, "index.html");
  const type = STATIC_TYPES[path.extname(file)] ?? "application/octet-stream";
  const data = await readFile(file).catch(() => undefined);
  if (!data) throw new HttpError(404, "Not found.");
  const headers: Record<string, string | number> = { "content-type": type, "content-length": data.length };
  if (type.startsWith("text/html")) {
    headers["content-security-policy"] =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    headers["cache-control"] = "no-store";
  } else headers["cache-control"] = "public, max-age=3600";
  res.writeHead(200, headers);
  res.end(data);
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const agent = opts.agent ?? (await DataAgent.create({ pack: opts.pack, config: opts.config }));
  const ownsAgent = !opts.agent;
  const identity = opts.identity ?? "os-user";
  const cors = new Set(opts.corsOrigins ?? []);
  const limiter = new RateLimiter(opts.askRateLimitPerMinute ?? 30);
  const policy = agent.config.policy;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    const origin = req.headers.origin;
    if (origin && cors.has(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(origin && cors.has(origin) ? 204 : 403);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    if (route === "GET /api/health") return send(res, 200, { ok: true });
    if (!url.pathname.startsWith("/api/")) {
      if (opts.staticDir && (req.method === "GET" || req.method === "HEAD"))
        return serveStatic(opts.staticDir, url.pathname, res);
      throw new HttpError(404, "Not found.");
    }

    const user = await resolveIdentity(req, identity);

    if (route === "GET /api/info") {
      const ent = await agent.entitlements(user);
      return send(res, 200, {
        product: opts.pack.productName,
        tagline: opts.pack.tagline,
        starters: opts.pack.starters,
        user: ent.userId,
        access: !agent.rowSecurityActive
          ? "all"
          : ent.all
            ? `all ${opts.pack.security!.keyLabel} values`
            : ent.keys.length
              ? `${opts.pack.security!.keyLabel}: ${ent.keys.join(", ")}`
              : "none",
        privacy: agent.privacy,
        classification: policy.classification,
        showSql: policy.showSql,
        exportFormats: policy.exportFormats.filter((f) => f !== "pdf"),
        dialect: agent.config.dialect,
      });
    }

    if (route === "POST /api/ask") {
      if (!limiter.take(user)) throw new HttpError(429, "Too many questions; wait a minute.");
      const body = parse(AskBody, await readJson(req));
      const response = await agent.ask({
        question: body.question,
        sessionId: body.sessionId,
        userId: user,
        options: body.maxRows ? { maxRows: body.maxRows } : undefined,
      });
      if (!policy.showSql) delete (response as { sql?: string }).sql;
      return send(res, 200, response);
    }

    if (route === "GET /api/conversations") {
      const search = url.searchParams.get("search") ?? undefined;
      return send(res, 200, await agent.listConversations({ userId: user, search, limit: 100 }));
    }

    const conv = /^\/api\/conversations\/([A-Za-z0-9_-]{1,100})$/.exec(url.pathname);
    if (conv) {
      const id = conv[1]!;
      if (req.method === "GET") {
        const c = await agent.getConversation(id, user);
        if (!c) throw new HttpError(404, "Conversation not found.");
        return send(res, 200, c);
      }
      if (req.method === "PATCH") {
        const body = parse(PatchBody, await readJson(req));
        let ok = true;
        if (body.title !== undefined) ok = (await agent.renameConversation(id, body.title, user)) && ok;
        if (body.pinned !== undefined) ok = (await agent.pinConversation(id, body.pinned, user)) && ok;
        if (!ok) throw new HttpError(404, "Conversation not found.");
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE") {
        if (!(await agent.deleteConversation(id, user))) throw new HttpError(404, "Conversation not found.");
        return send(res, 200, { ok: true });
      }
    }

    if (route === "POST /api/export") {
      const body = parse(ExportBody, await readJson(req));
      if (!policy.exportFormats.includes(body.format))
        throw new HttpError(403, "This download format is turned off by the security policy.");
      const c = await agent.getConversation(body.sessionId, user);
      const turn = body.seq === undefined ? c?.turns.at(-1) : c?.turns.find((t) => t.seq === body.seq);
      if (!turn) throw new HttpError(404, "Answer not found.");
      if (turn.response.status !== "answered")
        throw new HttpError(400, "That answer has no data to download.");
      const input: ExportInput = {
        ...fromResponse(turn.response),
        classification: policy.classification,
        csvLabelLine: policy.csvLabelLine,
        product: opts.pack.productName,
        preparedBy: user,
        generatedAt: new Date(),
      };
      if (body.report) input.reportDefinition = body.report;
      if (!policy.showSql) delete input.sql;
      if (body.allRows && turn.response.sql) {
        // Same guard and row security as the original question.
        const r = await agent.rerun(turn.response.sql, {
          userId: user,
          sessionId: body.sessionId,
          maxRows: policy.maxRows,
        });
        input.rows = r.rows;
      }
      const data =
        body.format === "csv"
          ? Buffer.from(toCsv(input), "utf8")
          : body.format === "xlsx"
            ? await toXlsx(input)
            : Buffer.from(toHtml(input), "utf8");
      const name = fileNameFor(input, body.format);
      await agent.recordExport({
        sessionId: body.sessionId,
        userId: user,
        format: body.format,
        rowCount: input.rows.length,
        file: name,
        sql: turn.response.sql,
      });
      res.writeHead(200, {
        "content-type": CONTENT_TYPES[body.format],
        "content-length": data.length,
        "content-disposition": `attachment; filename="${name.replace(/[^\w.\- ]/g, "_")}"`,
        "x-asksafe-rows": String(input.rows.length),
        "access-control-expose-headers": "content-disposition, x-asksafe-rows",
      });
      res.end(data);
      return;
    }

    throw new HttpError(404, "Not found.");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof IdentityError) return send(res, 401, { error: err.message });
      const name = (err as Error)?.name;
      if (name === "EntitlementError") return send(res, 403, { error: (err as Error).message });
      console.error(`[asksafe] ${req.method} ${req.url}: ${(err as Error)?.message ?? err}`);
      return send(res, 500, { error: "Internal error." });
    });
  });
  server.requestTimeout = 300_000;
  server.headersTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 8787, opts.host ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  return {
    url: `http://${host}:${addr.port}`,
    port: addr.port,
    identity: describeIdentity(identity),
    agent,
    server,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
      if (ownsAgent) await agent.close();
    },
  };
}
