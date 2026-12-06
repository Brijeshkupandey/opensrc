/**
 * Plug-in points: database adapter and AI provider registries, the Anthropic provider,
 * YAML pack manifests and per-dialect vocabulary expressions.
 */
import { mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dialectFor, loadConfig } from "../src/config.js";
import {
  createDataSource,
  registerDataSource,
  registeredDataSources,
  SqliteDataSource,
} from "../src/datasource/index.js";
import {
  AnthropicProvider,
  createModelProvider,
  effectiveBaseUrl,
  registeredProviders,
  registerProvider,
  ScriptedProvider,
} from "../src/llm/index.js";
import { loadPack } from "../src/pack.js";
import { RowSecurity } from "../src/security/row-security.js";
import { SemanticModel } from "../src/semantic/model.js";
import { toolSpecs } from "../src/tools/index.js";
import { salesPack } from "./fixtures/sales/pack.js";
import { MODEL_PATH, TEST_DB, TODAY, testModel } from "./helpers.js";

const cfg = (over: Parameters<typeof loadConfig>[0] = {}) => loadConfig(over, { fromEnv: false });

describe("database adapter registry", () => {
  it("has SQLite built in and opens it from the config", async () => {
    expect(registeredDataSources()).toContain("sqlite");
    const ds = await createDataSource(cfg({ database: { kind: "sqlite", path: TEST_DB } }));
    expect(ds).toBeInstanceOf(SqliteDataSource);
    expect(await ds.listTables()).toContain("SALES_ORDERS");
    await ds.close();
  });

  it("uses adapters registered by plug-ins", async () => {
    registerDataSource("fake-db", async (db) => new SqliteDataSource(db.path!));
    const ds = await createDataSource(
      cfg({ database: { kind: "fake-db", path: TEST_DB }, dialect: "sqlite" }),
    );
    expect(ds.dialect).toBe("sqlite");
    await ds.close();
  });

  it("explains how to install a missing adapter", async () => {
    await expect(
      createDataSource(cfg({ database: { kind: "nosuchdb" }, dialect: "sqlite" })),
    ).rejects.toThrow(/Install @asksafe\/db-nosuchdb/);
    await expect(createDataSource(cfg({ database: { kind: "../evil" }, dialect: "sqlite" }))).rejects.toThrow(
      /Invalid database kind/,
    );
  });

  it("derives the dialect from the database kind", () => {
    expect(dialectFor({ kind: "postgres" })).toBe("postgres");
    expect(dialectFor({ kind: "oracle" })).toBe("oracle");
    expect(dialectFor({ kind: "custom" }, "postgres")).toBe("postgres");
    expect(() => dialectFor({ kind: "custom" })).toThrow(/SQL_DIALECT/);
  });
});

describe("AI provider registry", () => {
  it("has OpenAI-compatible and Anthropic built in", () => {
    expect(registeredProviders()).toEqual(expect.arrayContaining(["openai", "anthropic"]));
    expect(effectiveBaseUrl({ provider: "openai" })).toBe("https://api.openai.com/v1");
    expect(effectiveBaseUrl({ provider: "anthropic" })).toBe("https://api.anthropic.com");
    expect(effectiveBaseUrl({ provider: "openai", baseUrl: "http://localhost:11434/v1" })).toBe(
      "http://localhost:11434/v1",
    );
  });

  it("creates registered providers and reports missing ones", async () => {
    registerProvider("fake-ai", async () => new ScriptedProvider(async () => {}));
    const p = await createModelProvider(cfg({ llm: { provider: "fake-ai" } }));
    expect(p.name).toBe("scripted");
    await expect(createModelProvider(cfg({ llm: { provider: "openai", apiKey: "k" } }))).rejects.toThrow(
      /LLM_MODEL/,
    );
    await expect(createModelProvider(cfg({ llm: { provider: "openai", model: "m" } }))).rejects.toThrow(
      /OPENAI_API_KEY/,
    );
    const local = await createModelProvider(
      cfg({ llm: { provider: "openai", model: "llama3", baseUrl: "http://localhost:11434/v1" } }),
    );
    expect(local.name).toBe("openai:llama3");
    await expect(createModelProvider(cfg({ llm: { provider: "anthropic", model: "m" } }))).rejects.toThrow(
      /ANTHROPIC_API_KEY/,
    );
    await expect(createModelProvider(cfg({ llm: { provider: "nosuchai" } }))).rejects.toThrow(
      /Install @asksafe\/provider-nosuchai/,
    );
  });
});

describe("AnthropicProvider", () => {
  let server: Server;
  let baseUrl = "";
  const received: { headers: Record<string, unknown>; body: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
        received.push({ headers: req.headers, body: json });
        const answered = json.messages.some((m) => Array.isArray(m.content) && m.role === "user");
        const content = answered
          ? [{ type: "text", text: "There are 5 regions." }]
          : [
              { type: "text", text: "Let me look." },
              { type: "tool_use", id: "tu_1", name: "list_tables", input: {} },
            ];
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ content, stop_reason: answered ? "end_turn" : "tool_use" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("runs the tool-calling loop with the Messages API", async () => {
    const provider = new AnthropicProvider({ baseUrl, apiKey: "secret", model: "claude-test" });
    const calls: string[] = [];
    const out = await provider.run({
      system: "sys",
      history: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "ok" },
      ],
      question: "How many regions?",
      tools: toolSpecs(),
      callTool: async (name) => {
        calls.push(name);
        return JSON.stringify({ tables: [] });
      },
      shouldStop: () => false,
      maxSteps: 5,
      timeoutMs: 10_000,
    });
    expect(calls).toEqual(["list_tables"]);
    expect(out.text).toBe("There are 5 regions.");
    const first = received[0]!;
    expect(first.headers["x-api-key"]).toBe("secret");
    expect(first.headers["anthropic-version"]).toBe("2023-06-01");
    expect(first.body.system).toBe("sys");
    expect(first.body.model).toBe("claude-test");
    expect((first.body.tools as unknown[]).length).toBe(toolSpecs().length);
    const second = received[1]!.body.messages as { role: string; content: unknown }[];
    expect(second.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_1" }],
    });
  });

  it("reports HTTP errors as provider errors", async () => {
    const provider = new AnthropicProvider({ baseUrl: "http://127.0.0.1:1", apiKey: "k", model: "m" });
    await expect(
      provider.run({
        system: "",
        history: [],
        question: "q",
        tools: [],
        callTool: async () => "{}",
        shouldStop: () => false,
        maxSteps: 1,
        timeoutMs: 2000,
      }),
    ).rejects.toThrow(/Model request failed/);
  });
});

describe("pack manifests", () => {
  const writePack = (manifest: string, files: Record<string, string> = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "pack-"));
    copyFileSync(MODEL_PATH, path.join(dir, "vocabulary.yaml"));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
    writeFileSync(path.join(dir, "pack.yaml"), manifest);
    return dir;
  };

  it("loads a folder with pack.yaml, vocabulary and seed module", async () => {
    const dir = writePack(
      `id: demo
name: Demo Assistant
tagline: Answers demo questions.
role: You are a careful analyst.
domainNotes: Revenue excludes cancelled orders.
starters: ["What were our sales last month?"]
seed: seed.mjs
security:
  keyLabel: region
  entitlementsSql: SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id
  tables:
    CUSTOMERS: { filter: "REGION_ID IN ({{keys}})" }
`,
      {
        "seed.mjs":
          "export function seedDatabase(out) { return { path: out, start: '', end: '', counts: {} }; }",
      },
    );
    const pack = await loadPack(dir);
    expect(pack.id).toBe("demo");
    expect(pack.productName).toBe("Demo Assistant");
    expect(pack.semanticModelPath).toBe(path.join(dir, "vocabulary.yaml"));
    expect(pack.seed?.("x.db", TODAY).path).toBe("x.db");
    expect(pack.security?.tables.CUSTOMERS?.mask).toEqual({});
  });

  it("rejects invalid manifests with clear messages", async () => {
    await expect(loadPack(writePack("id: Bad Id\nname: x\ntagline: x\nrole: x\n"))).rejects.toThrow(/id:/);
    await expect(
      loadPack(writePack("id: demo\nname: x\ntagline: x\nrole: x\nunknownField: 1\n")),
    ).rejects.toThrow(/unknownField|Unrecognized/);
    await expect(
      loadPack(writePack("id: demo\nname: x\ntagline: x\nrole: x\ngolden: missing.yaml\n")),
    ).rejects.toThrow(/golden questions file not found/);
    await expect(
      loadPack(
        writePack(
          "id: demo\nname: x\ntagline: x\nrole: x\nsecurity:\n  keyLabel: k\n  entitlementsSql: s\n  tables:\n    customers: {}\n",
        ),
      ),
    ).rejects.toThrow(/upper case/);
    await expect(loadPack(path.join(tmpdir(), "no-such-pack-dir"))).rejects.toThrow(/not found/);
  });
});

describe("dialects", () => {
  it("resolves per-dialect vocabulary expressions and reports missing ones", () => {
    const pg = SemanticModel.load(MODEL_PATH, "postgres", TODAY);
    expect(() => pg.resolve({ sqlite: "a" })).toThrow(/no postgres version/);
    expect(pg.resolve({ sqlite: "a", postgres: "b" })).toBe("b");
    expect(pg.resolve("x  +  {{today}}")).toBe(`x + ${TODAY}`);
  });

  it("masks the last four characters correctly in every dialect", () => {
    const ent = { userId: "ALICE", all: false, keys: ["1"] };
    const sql = (d: "sqlite" | "postgres" | "oracle") =>
      new RowSecurity(salesPack.security!, testModel(), d, d === "sqlite" ? "main" : "app").apply(
        "SELECT ORDER_NUMBER FROM SALES_ORDERS",
        ["SALES_ORDERS"],
        ent,
      );
    expect(sql("postgres")).toContain("'****' || RIGHT(CAST(ORDER_NUMBER AS TEXT), 4) END AS ORDER_NUMBER");
    expect(sql("postgres")).toContain("FROM app.SALES_ORDERS");
    expect(sql("oracle")).toContain("SUBSTR(CAST(ORDER_NUMBER AS VARCHAR2(4000)), -4)");
  });
});

describe("vocabulary draft from the catalogue", () => {
  it("drafts a valid vocabulary that matches the database", async () => {
    const { draftVocabulary, vocabularyYaml, isSensitiveName, humanize } =
      await import("../src/semantic/draft.js");
    const { validateModelAgainstDatabase } = await import("../src/semantic/model.js");
    const ds = new SqliteDataSource(TEST_DB);
    const { model, notes } = await draftVocabulary(ds, { name: "Sales draft" });
    expect(model.entities.map((e) => e.table)).toEqual(expect.arrayContaining(["SALES_ORDERS", "CUSTOMERS"]));
    const customers = model.entities.find((e) => e.table === "CUSTOMERS")!;
    expect(customers.columns.find((c) => c.name === "CONTACT_EMAIL")?.sensitive).toBe(true);
    expect(customers.columns.find((c) => c.name === "CONTACT_PHONE")?.sensitive).toBe(true);
    expect(customers.columns.find((c) => c.name === "SEGMENT")?.categorical).toBe(true);
    expect(customers.columns.find((c) => c.name === "CREDIT_LIMIT")?.format).toBe("currency");
    expect(customers.columns.find((c) => c.name === "CREATED_DATE")?.format).toBe("date");
    expect(model.relationships).toEqual(
      expect.arrayContaining([{ from: "SALES_ORDERS.CUSTOMER_ID", to: "CUSTOMERS.CUSTOMER_ID" }]),
    );
    expect(notes.join(" ")).toMatch(/No metrics/);
    // The YAML round-trips through the vocabulary loader and matches the database.
    const dir = mkdtempSync(path.join(tmpdir(), "draft-"));
    const file = path.join(dir, "vocabulary.yaml");
    writeFileSync(file, vocabularyYaml(model));
    const loaded = SemanticModel.load(file, "sqlite", TODAY);
    expect(await validateModelAgainstDatabase(loaded, ds)).toEqual([]);
    expect(loaded.sensitiveColumns().get("CUSTOMERS")?.has("CONTACT_EMAIL")).toBe(true);
    expect(isSensitiveName("SCORECARD")).toBe(false);
    expect(isSensitiveName("HOME_ADDRESS_LINE")).toBe(true);
    expect(humanize("customerId")).toBe("Customer id");
    await ds.close();
  });

  it("can be limited to chosen tables", async () => {
    const { draftVocabulary } = await import("../src/semantic/draft.js");
    const ds = new SqliteDataSource(TEST_DB);
    const { model, notes } = await draftVocabulary(ds, { tables: ["REGIONS", "CUSTOMERS", "NOPE"] });
    expect(model.entities.map((e) => e.table).sort()).toEqual(["CUSTOMERS", "REGIONS"]);
    expect(model.relationships).toEqual([{ from: "CUSTOMERS.REGION_ID", to: "REGIONS.REGION_ID" }]);
    expect(notes.join(" ")).toMatch(/NOPE was not found/);
    await ds.close();
  });
});

describe("lazy AI provider", () => {
  it("lets the agent start without an AI provider and reports it on the first question", async () => {
    const { DataAgent } = await import("../src/agent.js");
    const { MemoryAuditLog } = await import("../src/audit/audit-log.js");
    const { MemoryConversationStore } = await import("../src/memory/conversation-store.js");
    const agent = await DataAgent.create({
      fromEnv: false,
      audit: new MemoryAuditLog(),
      store: new MemoryConversationStore(),
      config: {
        database: { kind: "sqlite", path: TEST_DB },
        semanticModelPath: MODEL_PATH,
        today: TODAY,
        llm: { provider: "openai" },
      },
    });
    const res = await agent.ask({ question: "How many orders?", userId: "BOB" });
    expect(res.status).toBe("error");
    expect(res.error?.message ?? res.summary).toMatch(/OPENAI_API_KEY|LLM_MODEL/);
    await agent.close();
  });
});

describe("JSON Schemas", () => {
  it("are up to date with the validators (run pnpm gen:schemas after changes)", async () => {
    const { readFileSync } = await import("node:fs");
    const { SCHEMAS, schemaText } = await import("../scripts/gen-schemas.js");
    for (const [file, schema] of Object.entries(SCHEMAS))
      expect(readFileSync(path.join(import.meta.dirname, "..", "schemas", file), "utf8"), file).toBe(
        schemaText(schema),
      );
  });
});
