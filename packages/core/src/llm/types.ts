/**
 * Model provider abstraction. The agent's tools and workflow are provider-independent;
 * a provider only has to run a tool-calling conversation for one question.
 */

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
  /** When true, a successful call ends the turn (used for submit_answer). */
  terminal?: boolean;
}

export interface ProviderRunInput {
  system: string;
  history: ChatTurn[];
  question: string;
  tools: ProviderToolSpec[];
  /** Executes a tool and returns the JSON text to give back to the model. Never throws. */
  callTool(name: string, args: unknown): Promise<string>;
  /** True once the agent has its final answer (provider should stop). */
  shouldStop(): boolean;
  /** Hard cap on model round-trips / tool calls. */
  maxSteps: number;
  /** Overall time budget for this question. */
  timeoutMs: number;
}

export interface ProviderRunOutput {
  /** Last free-text message from the model, if any. */
  text?: string;
}

export interface ModelProvider {
  readonly name: string;
  run(input: ProviderRunInput): Promise<ProviderRunOutput>;
  close(): Promise<void>;
}

export class ModelProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelProviderError";
  }
}

/** Sent once when a model stops without calling submit_answer. */
export const SUBMIT_NUDGE =
  "You have not called submit_answer yet. Call submit_answer now with your final answer (use the jobId of the query that answers the question). Do not run more queries unless the last one failed.";
