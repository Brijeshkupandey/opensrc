import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationDetail, type AgentResponse } from "../src/contracts.js";
import { DataAgent, historyFor } from "../src/agent.js";
import { MemoryAuditLog } from "../src/audit/audit-log.js";
import {
  HISTORY_ROW_LIMIT,
  MemoryConversationStore,
  SqliteConversationStore,
  titleFromQuestion,
  type ConversationStore,
} from "../src/memory/conversation-store.js";
import { ScriptedProvider } from "../src/llm/scripted.js";
import { MODEL_PATH, TEST_DB, TODAY } from "./helpers.js";

const response = (question: string, extra: Partial<AgentResponse> = {}): AgentResponse => ({
  status: "answered",
  sessionId: "x",
  question,
  summary: `Answer to: ${question}. Second sentence here.`,
  columns: [{ name: "N", label: "N", type: "number" }],
  rows: [{ N: 1 }],
  rowCount: 1,
  truncated: false,
  definitionsUsed: [],
  assumptions: [],
  toolTrace: [],
  timings: { totalMs: 1, modelMs: 1, dbMs: 0 },
  ...extra,
});

const stores: [string, () => ConversationStore][] = [
  [
    "sqlite",
    () => new SqliteConversationStore(path.join(mkdtempSync(path.join(tmpdir(), "hist-")), "history.db")),
  ],
  ["memory", () => new MemoryConversationStore()],
];

describe.each(stores)("%s conversation store", (_name, make) => {
  it("creates, appends turns, auto-titles, lists newest first, renames, pins, searches and deletes", async () => {
    const store = make();
    const a = await store.create({ userId: "bri" });
    expect(a.title).toBe("New conversation");
    await store.appendTurn(a.id, "what were our sales last month?", response("sales last month"));
    await store.appendTurn(a.id, "compare that with August", response("compare"));
    await new Promise((r) => setTimeout(r, 5));
    const b = await store.create({ userId: "bri" });
    await store.appendTurn(
      b.id,
      "Top customers",
      response("top", { summary: "Juniper Works leads with $7.1M." }),
    );
    await store.create({ userId: "someone-else" });

    let list = await store.list({ userId: "bri" });
    expect(list.map((c) => c.id)).toEqual([b.id, a.id]);
    expect(list[1]).toMatchObject({
      title: "What were our sales last month",
      turnCount: 2,
      lastQuestion: "compare that with August",
    });

    expect(await store.rename(a.id, "  Sales review  ")).toBe(true);
    await store.appendTurn(a.id, "and July?", response("july")); // title must not be overwritten
    expect((await store.get(a.id))?.title).toBe("Sales review");

    await store.setPinned(b.id, false);
    await store.setPinned(a.id, true);
    list = await store.list({ userId: "bri" });
    expect(list[0]).toMatchObject({ id: a.id, pinned: true });

    expect((await store.list({ userId: "bri", search: "juniper" })).map((c) => c.id)).toEqual([b.id]);
    expect((await store.list({ userId: "bri", search: "100%_" })).length).toBe(0);

    const detail = await store.get(a.id);
    expect(() => ConversationDetail.parse(detail)).not.toThrow();
    expect(detail?.turns.map((t) => t.seq)).toEqual([1, 2, 3]);

    expect(await store.delete(a.id)).toBe(true);
    expect(await store.get(a.id)).toBeUndefined();
    await store.close();
  });

  it("caps stored rows per turn", async () => {
    const store = make();
    const c = await store.create();
    const rows = Array.from({ length: HISTORY_ROW_LIMIT + 50 }, (_, i) => ({ N: i }));
    const t = await store.appendTurn(c.id, "big", response("big", { rows, rowCount: rows.length }));
    expect(t.rowsStored).toBe(HISTORY_ROW_LIMIT);
    expect((await store.get(c.id))?.turns[0]?.response.rowCount).toBe(rows.length);
    await store.close();
  });
});

describe("SqliteConversationStore persistence", () => {
  it("survives closing and reopening (like restarting the app)", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "hist-")), "history.db");
    const s1 = new SqliteConversationStore(file);
    const c = await s1.create();
    await s1.appendTurn(c.id, "Revenue by region", response("r"));
    await s1.close();
    const s2 = new SqliteConversationStore(file);
    expect((await s2.get(c.id))?.turns[0]?.question).toBe("Revenue by region");
    await s2.close();
  });

  it("rejects invalid ids", async () => {
    const s = new SqliteConversationStore(":memory:");
    await expect(s.create({ id: "../../etc" })).rejects.toThrow();
    expect(await s.get("../x")).toBeUndefined();
  });
});

describe("titleFromQuestion", () => {
  it("makes short single-line titles", () => {
    expect(titleFromQuestion("  what were our sales\n last month??")).toBe("What were our sales last month");
    expect(titleFromQuestion("x".repeat(30) + " " + "y".repeat(40)).length).toBeLessThanOrEqual(61);
  });
});

describe("historyFor (model context)", () => {
  const conv = (n: number): ConversationDetail => ({
    id: "c",
    title: "t",
    createdAt: "",
    updatedAt: "",
    turnCount: n,
    pinned: false,
    turns: Array.from({ length: n }, (_, i) => ({
      seq: i + 1,
      at: "",
      question: `Q${i + 1}`,
      rowsStored: 1,
      response: response(`Q${i + 1}`, { sql: `SELECT ${i + 1}` }),
    })),
  });

  it("includes recent turns with SQL and rows", () => {
    const h = historyFor(conv(2));
    expect(h.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(h[1]?.content).toContain("[SQL used]\nSELECT 1");
    expect(h[1]?.content).toContain('[First rows] [{"N":1}]');
  });

  it("digests older turns so long conversations keep context without growing forever", () => {
    const h = historyFor(conv(10));
    expect(h[0]?.content).toContain("(Earlier in this conversation)");
    expect(h[0]?.content).toContain("Q1 → Answer to: Q1.");
    expect(h[0]?.content).not.toContain("Second sentence");
    expect(h.length).toBe(2 + 6 * 2);
    expect(h.at(-2)?.content).toBe("Q10");
  });
});

describe("DataAgent conversation API", () => {
  let agent: DataAgent | undefined;
  afterEach(async () => agent?.close());

  it("passes earlier turns to the model and exposes history like a chat app", async () => {
    const seen: string[] = [];
    agent = await DataAgent.create({
      provider: new ScriptedProvider(async ({ call, history, question }) => {
        seen.push(history.map((m) => m.content).join(" | "));
        const sql = question.includes("East")
          ? "SELECT r.REGION_NAME, COUNT(*) AS CUSTOMERS FROM CUSTOMERS c JOIN REGIONS r ON r.REGION_ID = c.REGION_ID WHERE r.REGION_NAME = 'East' GROUP BY 1"
          : "SELECT r.REGION_NAME, COUNT(*) AS CUSTOMERS FROM CUSTOMERS c JOIN REGIONS r ON r.REGION_ID = c.REGION_ID GROUP BY 1";
        const r = await call("run_query", { sql });
        await call("submit_answer", { status: "answered", summary: `Done: ${question}`, jobId: r.jobId });
      }),
      store: new MemoryConversationStore(),
      audit: new MemoryAuditLog(),
      config: {
        database: { kind: "sqlite", path: TEST_DB },
        semanticModelPath: MODEL_PATH,
        today: TODAY,
        dialect: "sqlite",
      },
    });
    const first = await agent.ask({ question: "Customers by region", userId: "bri" });
    const second = await agent.ask({ question: "Only East", sessionId: first.sessionId, userId: "bri" });
    expect(second.rows).toEqual([{ REGION_NAME: "East", CUSTOMERS: 57 }]);
    expect(seen[1]).toContain("Customers by region");
    expect(seen[1]).toContain("GROUP BY 1");

    const list = await agent.listConversations({ userId: "bri" });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: "Customers by region", turnCount: 2 });
    const detail = await agent.getConversation(first.sessionId);
    expect(detail?.turns[1]?.response.rows).toEqual(second.rows);

    const fresh = await agent.newConversation("bri", "Planning");
    expect((await agent.listConversations({ userId: "bri" }))[0]?.id).toBe(fresh.id);

    const rerun = await agent.rerun(second.sql!);
    expect(rerun.rows).toEqual(second.rows);
    await expect(agent.rerun("DELETE FROM CUSTOMERS")).rejects.toThrow(/rejected/);

    expect(await agent.deleteConversation(first.sessionId)).toBe(true);
    expect(await agent.getConversation(first.sessionId)).toBeUndefined();
  });
});
