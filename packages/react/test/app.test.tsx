/**
 * UI tests with a fake client: welcome screen, asking, answer card tabs, history, downloads,
 * access view and the REST client's request shape.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentResponse, ConversationDetail, ConversationSummary } from "@asksafe/core/contracts";
import { AskSafeApp, createRestClient, type AskSafeClient, type ServerInfo } from "../src/index";

beforeAll(() => {
  // jsdom lacks these browser APIs used by the chart.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })) as never;
  Element.prototype.scrollIntoView ??= () => {};
  // ECharts measures text on a canvas; jsdom has none.
  HTMLCanvasElement.prototype.getContext = (() => ({
    measureText: (t: string) => ({ width: t.length * 6 }),
    font: "",
  })) as never;
});
afterEach(cleanup);

const info: ServerInfo = {
  product: "Sales Assistant",
  tagline: "Answers sales questions.",
  starters: ["What were our sales last month?", "Top 5 products this year"],
  user: "ALICE",
  access: "region: 1",
  privacy: "summary",
  classification: "Confidential – Internal",
  showSql: true,
  exportFormats: ["xlsx", "csv", "html"],
  dialect: "sqlite",
};

const response = (question: string, sessionId = "s1"): AgentResponse =>
  ({
    sessionId,
    question,
    status: "answered",
    summary: "East leads with 57 customers.",
    columns: [
      { name: "REGION_NAME", label: "Region", type: "string" },
      { name: "CUSTOMERS", label: "Customers", type: "number", format: "integer" },
    ],
    rows: [
      { REGION_NAME: "East", CUSTOMERS: 57 },
      { REGION_NAME: "West", CUSTOMERS: 55 },
    ],
    rowCount: 2,
    truncated: false,
    sql: "SELECT REGION_NAME, COUNT(*) AS CUSTOMERS FROM CUSTOMERS GROUP BY 1",
    assumptions: ["All customers, active or not."],
    definitionsUsed: [],
    reportDefinition: {
      title: "Customers by region",
      columns: [
        { key: "REGION_NAME", label: "Region", visible: true },
        { key: "CUSTOMERS", label: "Customers", visible: true, format: "integer" },
      ],
      chart: { type: "bar", x: "REGION_NAME", y: ["CUSTOMERS"] },
    },
    timings: { totalMs: 10, dbMs: 2 },
  }) as unknown as AgentResponse;

function fakeClient() {
  const convs = new Map<string, ConversationDetail>();
  const client: AskSafeClient & { exported: unknown[] } = {
    exported: [],
    info: vi.fn(async () => info),
    ask: vi.fn(async ({ question, sessionId }) => {
      const id = sessionId ?? `s${convs.size + 1}`;
      const r = response(question, id);
      const c: ConversationDetail = convs.get(id) ?? {
        id,
        title: question,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turnCount: 0,
        pinned: false,
        turns: [],
      };
      c.turns.push({
        seq: c.turns.length,
        at: new Date().toISOString(),
        question,
        response: r,
        rowsStored: 2,
      });
      c.turnCount = c.turns.length;
      convs.set(id, c);
      return r;
    }),
    listConversations: vi.fn(async () =>
      [...convs.values()].map(({ turns: _t, ...s }) => s as ConversationSummary),
    ),
    getConversation: vi.fn(async (id: string) => convs.get(id)),
    renameConversation: vi.fn(async (id: string, title: string) => {
      convs.get(id)!.title = title;
    }),
    pinConversation: vi.fn(async () => {}),
    deleteConversation: vi.fn(async (id: string) => {
      convs.delete(id);
    }),
    exportReport: vi.fn(async (req) => {
      client.exported.push(req);
      return { saved: true, fileName: "Customers by region.csv", rows: 2 };
    }),
  };
  return client;
}

describe("AskSafeApp", () => {
  it("shows the product, starters, classification and the caller's access", async () => {
    render(<AskSafeApp client={fakeClient()} />);
    expect(await screen.findByText("Answers sales questions.")).toBeTruthy();
    expect(screen.getByTestId("classification-banner").textContent).toMatch(/Confidential – Internal/);
    expect(screen.getByText("What were our sales last month?")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("status-access").textContent).toMatch(/region: 1/));
    expect(screen.getByTestId("status-privacy").textContent).toMatch(/totals only/);
    expect(screen.getByTestId("product-name").textContent).toMatch(/SASales Assistant/);
  });

  it("asks a starter question and shows the answer with table, chart and SQL tabs", async () => {
    const client = fakeClient();
    render(<AskSafeApp client={client} product={{ logo: "SA" }} />);
    fireEvent.click(await screen.findByText("What were our sales last month?"));
    const card = await screen.findByTestId("answer-card");
    expect(card.textContent).toMatch(/East leads with 57 customers/);
    expect(client.ask).toHaveBeenCalledWith({
      question: "What were our sales last month?",
      sessionId: undefined,
    });
    fireEvent.click(screen.getByRole("button", { name: /table/i }));
    expect(screen.getByText("West")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /sql/i }));
    expect(card.textContent).toMatch(/SELECT REGION_NAME/);
    await waitFor(() =>
      expect(screen.getByTestId("conversation-title").textContent).toBe("What were our sales last month?"),
    );
  });

  it("downloads through the client with the current report", async () => {
    const client = fakeClient();
    render(<AskSafeApp client={client} />);
    fireEvent.click(await screen.findByText("Top 5 products this year"));
    await screen.findByTestId("answer-card");
    fireEvent.click(screen.getByRole("button", { name: /download/i }));
    await act(async () => {
      fireEvent.click(screen.getByTestId("download-csv"));
    });
    expect(client.exported).toHaveLength(1);
    expect(client.exported[0]).toMatchObject({
      format: "csv",
      seq: 0,
      report: { title: "Customers by region" },
    });
    expect((await screen.findByTestId("download-notice")).textContent).toMatch(
      /Customers by region.csv \(2 rows\)/,
    );
  });

  it("hides SQL when the policy says so and shows the access view", async () => {
    const client = fakeClient();
    client.info = vi.fn(async () => ({ ...info, showSql: false, exportFormats: [] }));
    render(<AskSafeApp client={client} />);
    fireEvent.click(await screen.findByText("Top 5 products this year"));
    await screen.findByTestId("answer-card");
    expect(screen.queryByRole("button", { name: /^sql$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
    fireEvent.click(screen.getByText("Access & security"));
    const about = await screen.findByTestId("about-view");
    expect(about.textContent).toMatch(/Signed in asALICE/);
    expect(about.textContent).toMatch(/DownloadsTurned off/);
  });

  it("reports a server that cannot be reached", async () => {
    const client = fakeClient();
    client.info = vi.fn(async () => {
      throw new Error("Not signed in.");
    });
    render(<AskSafeApp client={client} />);
    await waitFor(() => expect(screen.getByTestId("status-bar").textContent).toMatch(/Not signed in/));
  });
});

describe("createRestClient", () => {
  it("sends the bearer token, JSON bodies and URL-encoded ids", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/api/export"))
        return new Response("a,b\n1,2", {
          headers: { "content-disposition": 'attachment; filename="r.csv"', "x-asksafe-rows": "1" },
        });
      if (url.includes("/missing"))
        return new Response(JSON.stringify({ error: "Conversation not found." }), { status: 404 });
      if (url.endsWith("/api/ask"))
        return new Response(JSON.stringify({ error: "Too many questions; wait a minute." }), { status: 429 });
      return new Response(JSON.stringify({ ok: true }));
    });
    const saved: string[] = [];
    const client = createRestClient({
      baseUrl: "https://api.example.com/",
      getToken: () => "tok",
      fetch: fetchMock as unknown as typeof fetch,
      saveFile: (_b, name) => void saved.push(name),
    });
    await client.info();
    expect(calls[0]!.url).toBe("https://api.example.com/api/info");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(await client.getConversation("missing")).toBeUndefined();
    await expect(client.ask({ question: "q" })).rejects.toThrow(/Too many questions/);
    await client.renameConversation("a/b", "New");
    expect(calls.at(-1)!.url).toBe("https://api.example.com/api/conversations/a%2Fb");
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({ title: "New" });
    const r = await client.exportReport({
      response: response("q"),
      seq: 0,
      report: response("q").reportDefinition!,
      format: "csv",
      allRows: true,
    });
    expect(r).toEqual({ saved: true, fileName: "r.csv", rows: 1 });
    expect(saved).toEqual(["r.csv"]);
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toMatchObject({
      sessionId: "s1",
      seq: 0,
      format: "csv",
      allRows: true,
    });
  });
});
