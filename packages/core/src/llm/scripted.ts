/**
 * Deterministic provider for tests and demos: a script decides which tools to call.
 * Lets the whole agent pipeline (tools, guardrails, jobs, response assembly) be tested without an LLM.
 */
import type { ChatTurn, ModelProvider, ProviderRunInput, ProviderRunOutput } from "./types.js";

export interface ScriptContext {
  question: string;
  history: ChatTurn[];
  system: string;
  /** Call a tool; returns the parsed JSON result. */
  call: (name: string, args: unknown) => Promise<Record<string, unknown>>;
}

export type Script = (ctx: ScriptContext) => Promise<string | void>;

export class ScriptedProvider implements ModelProvider {
  readonly name = "scripted";
  constructor(private readonly script: Script) {}

  async run(input: ProviderRunInput): Promise<ProviderRunOutput> {
    const text = await this.script({
      question: input.question,
      history: input.history,
      system: input.system,
      call: async (name, args) => JSON.parse(await input.callTool(name, args)) as Record<string, unknown>,
    });
    return { text: text ?? undefined };
  }

  async close(): Promise<void> {}
}
