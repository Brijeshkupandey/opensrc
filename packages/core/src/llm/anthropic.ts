/**
 * Anthropic Messages API provider (Claude models). Runs the tool-calling loop itself.
 */
import {
  ModelProviderError,
  SUBMIT_NUDGE,
  type ModelProvider,
  type ProviderRunInput,
  type ProviderRunOutput,
} from "./types.js";

export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const API_VERSION = "2023-06-01";

export interface AnthropicProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Maximum output tokens per model turn (default 4096). */
  maxTokens?: number;
}

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface Message {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export class AnthropicProvider implements ModelProvider {
  readonly name: string;

  constructor(private readonly opts: AnthropicProviderOptions) {
    this.name = `anthropic:${opts.model}`;
  }

  async run(input: ProviderRunInput): Promise<ProviderRunOutput> {
    const deadline = Date.now() + input.timeoutMs;
    const messages: Message[] = [
      ...input.history.map((h) => ({ role: h.role, content: h.content }) as Message),
      { role: "user", content: input.question },
    ];
    const tools = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));

    let lastText: string | undefined;
    let nudged = false;
    for (let step = 0; step < input.maxSteps; step++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ModelProviderError("Model time budget exceeded.");
      const content = await this.complete(input.system, messages, tools, Math.min(remaining, 120_000));
      messages.push({ role: "assistant", content });
      const text = content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) lastText = text;
      const calls = content.filter(
        (b): b is { type: "tool_use"; id: string; name: string; input: unknown } => b.type === "tool_use",
      );
      if (!calls.length) {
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
      const results: ContentBlock[] = [];
      for (const call of calls) {
        const out = await input.callTool(call.name, call.input ?? {});
        results.push({ type: "tool_result", tool_use_id: call.id, content: out });
      }
      messages.push({ role: "user", content: results });
      if (input.shouldStop()) return { text: lastText };
    }
    return { text: lastText };
  }

  private async complete(
    system: string,
    messages: Message[],
    tools: unknown[],
    timeoutMs: number,
  ): Promise<ContentBlock[]> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.opts.apiKey,
          "anthropic-version": API_VERSION,
        },
        body: JSON.stringify({
          model: this.opts.model,
          max_tokens: this.opts.maxTokens ?? 4096,
          system,
          messages,
          tools,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ModelProviderError(`Model request failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ModelProviderError(`Model API returned ${res.status}: ${body.slice(0, 500)}`);
    }
    const json = (await res.json()) as { content?: ContentBlock[] };
    if (!Array.isArray(json.content)) throw new ModelProviderError("Model API returned no content.");
    return json.content;
  }

  async close(): Promise<void> {}
}
