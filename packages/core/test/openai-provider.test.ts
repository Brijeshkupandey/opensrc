import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/llm/openai.js";
import { toolSpecs } from "../src/tools/index.js";

/** A fake OpenAI-compatible server: first asks for a tool call, then answers with text. */
let server: Server;
let baseUrl = "";
const received: { messages: { role: string; content: string | null }[]; tools: unknown[] }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      received.push(json);
      const hasToolResult = json.messages.some((m: { role: string }) => m.role === "tool");
      const message = hasToolResult
        ? { role: "assistant", content: "There are 5 regions." }
        : {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "list_tables", arguments: "{}" } },
            ],
          };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("OpenAICompatibleProvider", () => {
  it("runs the tool-calling loop and returns the final text", async () => {
    const provider = new OpenAICompatibleProvider({ baseUrl, model: "test-model", apiKey: "k" });
    const calls: string[] = [];
    const out = await provider.run({
      system: "sys",
      history: [{ role: "user", content: "earlier" }],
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
    expect(received[0]?.messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
    expect(received[0]?.tools.length).toBe(toolSpecs().length);
    expect(received[1]?.messages.at(-1)).toMatchObject({ role: "tool" });
  });

  it("produces JSON Schemas for every tool", () => {
    for (const t of toolSpecs()) {
      expect(t.parameters.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(10);
    }
    expect(toolSpecs().find((t) => t.name === "submit_answer")?.terminal).toBe(true);
  });

  it("reports HTTP errors as provider errors", async () => {
    const provider = new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:1/v1", model: "x" });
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
