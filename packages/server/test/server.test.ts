/**
 * REST API: identity (proxy header, JWT), row security per caller, conversation ownership,
 * input limits, CORS, rate limits, exports and audit.
 */
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DataAgent,
  MemoryAuditLog,
  MemoryConversationStore,
  ScriptedProvider,
  SecurityPolicy,
  type AgentPack,
  type Script,
} from "@asksafe/core";
import { startServer, verifyJwt, type RunningServer } from "../src/index.js";

/** Parse a JSON response body (tests read loosely typed JSON). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const j = (r: Response): Promise<any> => r.json();

const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales");
const TEST_DB = path.resolve(import.meta.dirname, "../../core/.data/test.db");
const TODAY = "2026-10-22";
const SECRET = "proxy-secret-123";

const pack: AgentPack = {
  id: "sales",
  productName: "Sales Assistant",
  tagline: "Answers sales questions.",
  rootDir: FIXTURE,
  semanticModelPath: path.join(FIXTURE, "sales.yaml"),
  role: "r",
  domainNotes: "",
  starters: ["What were our sales last month?"],
  security: {
    keyLabel: "region",
    entitlementsSql: "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id",
    tables: {
      CUSTOMERS: { filter: "REGION_ID IN ({{keys}})", mask: {} },
      SALES_ORDERS: {
        filter: "CUSTOMER_ID IN (SELECT CUSTOMER_ID FROM {{base:CUSTOMERS}} WHERE REGION_ID IN ({{keys}}))",
        mask: { ORDER_NUMBER: "last4" },
      },
    },
  },
};

/** The scripted "model" answers every question with the SQL written after "SQL:" in the question. */
const script: Script = async ({ call, question }) => {
  const sql = question.split("SQL:")[1]?.trim() ?? "SELECT COUNT(*) AS N FROM REGIONS";
  const r = await call("run_query", { sql });
  if (r.ok === false) {
    await call("submit_answer", { status: "refused", summary: "Not allowed." });
    return;
  }
  await call("submit_answer", { status: "answered", summary: "Here you go.", jobId: r.jobId });
};

async function makeAgent(policy: Partial<SecurityPolicy> = {}) {
  const audit = new MemoryAuditLog();
  const agent = await DataAgent.create({
    pack,
    provider: new ScriptedProvider(script),
    audit,
    store: new MemoryConversationStore(),
    fromEnv: false,
    config: {
      database: { kind: "sqlite", path: TEST_DB },
      dialect: "sqlite",
      today: TODAY,
      policy: SecurityPolicy.parse(policy),
    },
  });
  return { agent, audit };
}

describe("REST API with a trusted proxy header", () => {
  let srv: RunningServer;
  let audit: MemoryAuditLog;
  const as = (user: string | undefined, init: RequestInit = {}, secret = SECRET) => ({
    ...init,
    headers: {
      "content-type": "application/json",
      ...(user ? { "x-remote-user": user } : {}),
      ...(secret ? { "x-asksafe-proxy-secret": secret } : {}),
      ...(init.headers as Record<string, string>),
    },
  });
  const ask = (user: string, question: string, sessionId?: string) =>
    fetch(`${srv.url}/api/ask`, as(user, { method: "POST", body: JSON.stringify({ question, sessionId }) }));

  beforeAll(async () => {
    const made = await makeAgent({ exportFormats: ["csv", "xlsx", "html"] });
    audit = made.audit;
    srv = await startServer({
      pack,
      agent: made.agent,
      port: 0,
      identity: { kind: "header", header: "x-remote-user", secret: SECRET },
      corsOrigins: ["https://app.example.com"],
      askRateLimitPerMinute: 1000,
    });
  });
  afterAll(async () => {
    await srv.close();
    await srv.agent.close();
  });

  it("answers health checks without identity, and rejects requests that bypass the proxy", async () => {
    expect(await j(await fetch(`${srv.url}/api/health`))).toEqual({ ok: true });
    expect((await fetch(`${srv.url}/api/info`, as("ALICE", {}, "wrong"))).status).toBe(401);
    expect((await fetch(`${srv.url}/api/info`, as("ALICE", {}, ""))).status).toBe(401);
    expect((await fetch(`${srv.url}/api/info`, as("bad user!", {}))).status).toBe(401);
  });

  it("reports the caller's access", async () => {
    const info = await j(await fetch(`${srv.url}/api/info`, as("CAROL")));
    expect(info).toMatchObject({
      product: "Sales Assistant",
      user: "CAROL",
      access: "region: 2, 3",
      showSql: true,
    });
    const nobody = await j(await fetch(`${srv.url}/api/info`, as("MALLORY")));
    expect(nobody.access).toBe("none");
  });

  it("applies row security for the identified caller only", async () => {
    const q = "regions SQL: SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS";
    const alice = await j(await ask("ALICE", q));
    const bob = await j(await ask("BOB", q));
    expect(alice.status).toBe("answered");
    expect(alice.rows[0].N).toBe(1);
    expect(bob.rows[0].N).toBeGreaterThan(1);
    // A userId in the body is rejected: identity never comes from the request.
    const spoof = await fetch(
      `${srv.url}/api/ask`,
      as("ALICE", { method: "POST", body: JSON.stringify({ question: q, userId: "BOB" }) }),
    );
    expect(spoof.status).toBe(400);
  });

  it("keeps each user's conversations private", async () => {
    const first = await j(await ask("ALICE", "orders SQL: SELECT ORDER_NUMBER FROM SALES_ORDERS LIMIT 3"));
    const list = await j(await fetch(`${srv.url}/api/conversations`, as("ALICE")));
    expect(list.some((c: { id: string }) => c.id === first.sessionId)).toBe(true);
    const others = await j(await fetch(`${srv.url}/api/conversations`, as("CAROL")));
    expect(others.some((c: { id: string }) => c.id === first.sessionId)).toBe(false);
    expect((await fetch(`${srv.url}/api/conversations/${first.sessionId}`, as("CAROL"))).status).toBe(404);
    expect(
      (await fetch(`${srv.url}/api/conversations/${first.sessionId}`, as("CAROL", { method: "DELETE" })))
        .status,
    ).toBe(404);
    // Continuing someone else's conversation does not leak it.
    const hijack = await j(await ask("CAROL", "more SQL: SELECT 1 AS X FROM REGIONS", first.sessionId));
    expect(hijack.status).toBe("error");
    // Rename and pin
    const patch = await fetch(
      `${srv.url}/api/conversations/${first.sessionId}`,
      as("ALICE", { method: "PATCH", body: JSON.stringify({ title: "My orders", pinned: true }) }),
    );
    expect(patch.status).toBe(200);
    const detail = await j(await fetch(`${srv.url}/api/conversations/${first.sessionId}`, as("ALICE")));
    expect(detail).toMatchObject({ title: "My orders", pinned: true });
    expect(detail.turns[0].response.rows[0].ORDER_NUMBER).toMatch(/^\*\*\*\*/);
  });

  it("downloads classified exports and records them in the audit log", async () => {
    const res = await j(
      await ask(
        "ALICE",
        "orders SQL: SELECT ORDER_ID, ORDER_DATE FROM SALES_ORDERS ORDER BY ORDER_ID LIMIT 5",
      ),
    );
    const csv = await fetch(
      `${srv.url}/api/export`,
      as("ALICE", { method: "POST", body: JSON.stringify({ sessionId: res.sessionId, format: "csv" }) }),
    );
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-disposition")).toMatch(/attachment; filename=".+\.csv"/);
    expect((await csv.text()).split("\n").length).toBeGreaterThanOrEqual(6);
    const xlsx = await fetch(
      `${srv.url}/api/export`,
      as("ALICE", { method: "POST", body: JSON.stringify({ sessionId: res.sessionId, format: "xlsx" }) }),
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await xlsx.arrayBuffer()) as unknown as ArrayBuffer);
    expect(wb.worksheets.length).toBeGreaterThan(0);
    expect(audit.events.some((e) => e.event === "export" && e.userId === "ALICE")).toBe(true);
    // Another user cannot export it.
    const steal = await fetch(
      `${srv.url}/api/export`,
      as("BOB", { method: "POST", body: JSON.stringify({ sessionId: res.sessionId, format: "csv" }) }),
    );
    expect(steal.status).toBe(404);
  });

  it("validates input and limits body size", async () => {
    expect((await ask("ALICE", "")).status).toBe(400);
    const big = await fetch(
      `${srv.url}/api/ask`,
      as("ALICE", { method: "POST", body: JSON.stringify({ question: "x".repeat(70_000) }) }),
    );
    expect(big.status).toBe(413);
    const text = await fetch(
      `${srv.url}/api/ask`,
      as("ALICE", { method: "POST", body: "hello", headers: { "content-type": "text/plain" } }),
    );
    expect(text.status).toBe(415);
    expect((await fetch(`${srv.url}/api/nope`, as("ALICE"))).status).toBe(404);
  });

  it("sends security headers and honours the CORS allow-list", async () => {
    const r = await fetch(
      `${srv.url}/api/info`,
      as("ALICE", { headers: { origin: "https://app.example.com" } }),
    );
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    const evil = await fetch(
      `${srv.url}/api/info`,
      as("ALICE", { headers: { origin: "https://evil.example" } }),
    );
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const pre = await fetch(`${srv.url}/api/ask`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(pre.status).toBe(403);
  });
});

describe("REST API policy and limits", () => {
  it("hides SQL, blocks disabled formats and rate-limits questions", async () => {
    const { agent } = await makeAgent({ showSql: false, exportFormats: ["xlsx"] });
    const srv = await startServer({
      pack,
      agent,
      port: 0,
      identity: () => "BOB",
      askRateLimitPerMinute: 2,
    });
    try {
      const post = (url: string, body: unknown) =>
        fetch(`${srv.url}${url}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const a = await j(await post("/api/ask", { question: "q SQL: SELECT COUNT(*) AS N FROM REGIONS" }));
      expect(a.status).toBe("answered");
      expect(a.sql).toBeUndefined();
      expect((await post("/api/export", { sessionId: a.sessionId, format: "csv" })).status).toBe(403);
      await post("/api/ask", { question: "again" });
      expect((await post("/api/ask", { question: "third" })).status).toBe(429);
    } finally {
      await srv.close();
      await agent.close();
    }
  });
});

describe("JWT identity", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const hs = (claims: Record<string, unknown>, secret = "s3cret", alg = "HS256") => {
    const head = b64({ alg, typ: "JWT" });
    const body = b64(claims);
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  };
  const now = Math.floor(Date.now() / 1000);

  it("accepts valid HS256 tokens and checks expiry, issuer and audience", () => {
    const opts = { kind: "jwt" as const, secret: "s3cret", issuer: "https://sso", audience: "asksafe" };
    expect(verifyJwt(hs({ sub: "ALICE", exp: now + 60, iss: "https://sso", aud: "asksafe" }), opts).sub).toBe(
      "ALICE",
    );
    expect(() =>
      verifyJwt(hs({ sub: "A", exp: now - 3600, iss: "https://sso", aud: "asksafe" }), opts),
    ).toThrow(/expired/);
    expect(() => verifyJwt(hs({ sub: "A", iss: "https://sso", aud: "asksafe" }), opts)).toThrow(/no expiry/);
    expect(() => verifyJwt(hs({ sub: "A", exp: now + 60, iss: "x", aud: "asksafe" }), opts)).toThrow(
      /issuer/,
    );
    expect(() => verifyJwt(hs({ sub: "A", exp: now + 60, iss: "https://sso", aud: "other" }), opts)).toThrow(
      /audience/,
    );
    expect(() => verifyJwt(hs({ sub: "A", exp: now + 60 }, "wrong"), opts)).toThrow(/signature/);
    // "alg: none" and unknown algorithms are refused.
    const none = `${b64({ alg: "none" })}.${b64({ sub: "A", exp: now + 60 })}.`;
    expect(() => verifyJwt(none, opts)).toThrow(/not allowed/);
  });

  it("accepts RS256 with a public key and refuses HS256 tokens signed with that key", () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const head = b64({ alg: "RS256" });
    const body = b64({ sub: "CAROL", exp: now + 60 });
    const sig = sign("sha256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    const opts = { kind: "jwt" as const, publicKey: pem };
    expect(verifyJwt(`${head}.${body}.${sig}`, opts).sub).toBe("CAROL");
    // Algorithm confusion: an HS256 token "signed" with the public key text must fail.
    expect(() => verifyJwt(hs({ sub: "X", exp: now + 60 }, pem), opts)).toThrow(/not allowed/);
  });

  it("identifies API callers by their bearer token", async () => {
    const { agent } = await makeAgent();
    const srv = await startServer({ pack, agent, port: 0, identity: { kind: "jwt", secret: "s3cret" } });
    try {
      const get = (token?: string) =>
        fetch(`${srv.url}/api/info`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      expect((await get()).status).toBe(401);
      expect((await get("abc.def.ghi")).status).toBe(401);
      expect((await j(await get(hs({ sub: "ALICE", exp: now + 60 })))).user).toBe("ALICE");
    } finally {
      await srv.close();
      await agent.close();
    }
  });
});

describe("serving the browser UI", () => {
  it("serves files from the UI folder with a strict CSP and never escapes the folder", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(path.join(tmpdir(), "ui-"));
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>UI</title>");
    writeFileSync(path.join(dir, "assets", "app.js"), "console.log(1)");
    const { agent } = await makeAgent();
    const srv = await startServer({ pack, agent, port: 0, identity: () => "BOB", staticDir: dir });
    try {
      const html = await fetch(`${srv.url}/`);
      expect(await html.text()).toMatch(/<title>UI<\/title>/);
      expect(html.headers.get("content-security-policy")).toMatch(/default-src 'self'/);
      const js = await fetch(`${srv.url}/assets/app.js`);
      expect(js.headers.get("content-type")).toMatch(/javascript/);
      // Unknown paths fall back to the app; traversal attempts never leave the folder.
      expect(await (await fetch(`${srv.url}/some/route`)).text()).toMatch(/<title>UI/);
      for (const evil of ["/../package.json", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f..%2fetc%2fpasswd"]) {
        const r = await fetch(`${srv.url}${evil}`);
        const body = await r.text();
        expect(body).not.toMatch(/root:|"name"/);
      }
      expect((await fetch(`${srv.url}/api/unknown`)).status).toBe(404);
    } finally {
      await srv.close();
      await agent.close();
    }
  });
});
