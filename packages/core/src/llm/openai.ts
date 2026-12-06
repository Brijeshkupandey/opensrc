/**
 * OpenAI-compatible Chat Completions provider (OpenAI, Azure OpenAI v1 endpoint, Ollama, LM Studio, vLLM, ...).
 * Runs the tool-calling loop itself.
 */
import {
  ModelProviderError,
  SUBMIT_NUDGE,
  type ModelProvider,
  type ProviderRunInput,
  type ProviderRunOutput,
} from "./types.js";

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;

  constructor(private readonly opts: OpenAIProviderOptions) {
    this.name = `openai:${opts.model}`;
  }

  async run(input: ProviderRunInput): Promise<ProviderRunOutput> {
    const deadline = Date.now() + input.timeoutMs;
    const messages: ChatMessage[] = [
      { role: "system", content: input.system },
      ...input.history.map((h) => ({ role: h.role, content: h.content }) as ChatMessage),
      { role: "user", content: input.question },
    ];
    const tools = input.tools.map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));

    let lastText: string | undefined;
    let nudged = false;
    for (let step = 0; step < input.maxSteps; step++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ModelProviderError("Model time budget exceeded.");
      const msg = await this.complete(messages, tools, Math.min(remaining, 120_000));
      messages.push(msg);
      if (msg.content) lastText = msg.content;
      if (!msg.tool_calls?.length) {
        if (
          !nudged &&
          step > 0 &&
          !input.shouldStop() &&
          input.tools.some((t) => t.name === "submit_answer")
        ) {
          nudged = true;
          messages.push({ role: "user", content: SUBMIT_NUDGE });
          continue;
        }
        return { text: lastText };
      }
      for (const call of msg.tool_calls) {
        const out = await input.callTool(call.function.name, call.function.arguments);
        messages.push({ role: "tool", tool_call_id: call.id, content: out });
      }
      if (input.shouldStop()) return { text: lastText };
    }
    return { text: lastText };
  }

  private async complete(messages: ChatMessage[], tools: unknown[], timeoutMs: number): Promise<ChatMessage> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.opts.apiKey) {
      headers.authorization = `Bearer ${this.opts.apiKey}`;
      if (/azure/i.test(this.opts.baseUrl)) headers["api-key"] = this.opts.apiKey;
    }
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.opts.model, messages, tools, tool_choice: "auto" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ModelProviderError(`Model request failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ModelProviderError(`Model API returned ${res.status}: ${body.slice(0, 500)}`);
    }
    const json = (await res.json()) as { choices?: { message?: ChatMessage }[] };
    const msg = json.choices?.[0]?.message;
    if (!msg) throw new ModelProviderError("Model API returned no message.");
    return { role: "assistant", content: msg.content ?? null, tool_calls: msg.tool_calls };
  }

  async close(): Promise<void> {}
}
