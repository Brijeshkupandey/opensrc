import type { AgentConfig, LlmConfig } from "../config.js";
import { AnthropicProvider, ANTHROPIC_DEFAULT_BASE_URL } from "./anthropic.js";
import { OpenAICompatibleProvider, OPENAI_DEFAULT_BASE_URL } from "./openai.js";
import { ModelProviderError, type ModelProvider } from "./types.js";

export * from "./types.js";
export { OpenAICompatibleProvider } from "./openai.js";
export { AnthropicProvider } from "./anthropic.js";
export { ScriptedProvider, type Script, type ScriptContext } from "./scripted.js";

/** Creates a model provider from the AI settings. */
export type ProviderFactory = (llm: LlmConfig, config: AgentConfig) => Promise<ModelProvider>;

interface ProviderEntry {
  factory: ProviderFactory;
  /** Endpoint used when none is configured (checked against the policy's allowed URLs). */
  defaultBaseUrl?: string;
}

const providers = new Map<string, ProviderEntry>();

/**
 * Register an AI provider under a name. Provider packages call this when imported,
 * e.g. `import "@asksafe/provider-copilot"` registers "copilot".
 */
export function registerProvider(name: string, factory: ProviderFactory, defaultBaseUrl?: string): void {
  providers.set(name, { factory, defaultBaseUrl });
}

export function registeredProviders(): string[] {
  return [...providers.keys()].sort();
}

/** The endpoint a provider will call: the configured one or the provider's default. */
export function effectiveBaseUrl(llm: LlmConfig): string | undefined {
  return llm.baseUrl ?? providers.get(llm.provider)?.defaultBaseUrl;
}

const requireModel = (llm: LlmConfig): string => {
  if (!llm.model) throw new ModelProviderError(`LLM_MODEL is required for the ${llm.provider} provider.`);
  return llm.model;
};

registerProvider(
  "openai",
  async (llm) => {
    const baseUrl = llm.baseUrl ?? OPENAI_DEFAULT_BASE_URL;
    // Local servers (Ollama, LM Studio) need no key; the OpenAI cloud does.
    if (!llm.apiKey && baseUrl === OPENAI_DEFAULT_BASE_URL)
      throw new ModelProviderError(
        "Set OPENAI_API_KEY (or LLM_API_KEY) for the openai provider, or set a local baseUrl.",
      );
    return new OpenAICompatibleProvider({
      baseUrl,
      apiKey: llm.apiKey || undefined,
      model: requireModel(llm),
    });
  },
  OPENAI_DEFAULT_BASE_URL,
);

registerProvider(
  "anthropic",
  async (llm) => {
    if (!llm.apiKey)
      throw new ModelProviderError("Set ANTHROPIC_API_KEY (or LLM_API_KEY) for the anthropic provider.");
    return new AnthropicProvider({
      baseUrl: llm.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL,
      apiKey: llm.apiKey,
      model: requireModel(llm),
    });
  },
  ANTHROPIC_DEFAULT_BASE_URL,
);

/**
 * Create the configured model provider. Unknown names are loaded from `@asksafe/provider-<name>`
 * when that package is installed.
 */
export async function createModelProvider(config: AgentConfig): Promise<ModelProvider> {
  const name = config.llm.provider;
  if (!providers.has(name)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) throw new ModelProviderError(`Invalid AI provider "${name}".`);
    try {
      await import(`@asksafe/provider-${name}`);
    } catch {
      // reported below
    }
  }
  const entry = providers.get(name);
  if (!entry)
    throw new ModelProviderError(
      `Unknown AI provider "${name}". Install @asksafe/provider-${name} (available: ${registeredProviders().join(", ")}).`,
    );
  return entry.factory(config.llm, config);
}

/**
 * A provider that is created on first use. Lets hosts that only use the guarded tools (for example the
 * MCP server driven by an editor's own AI) start without an AI provider being configured.
 */
export class LazyModelProvider implements ModelProvider {
  readonly name: string;
  private inner?: Promise<ModelProvider>;

  constructor(private readonly config: AgentConfig) {
    this.name = config.llm.model ? `${config.llm.provider}:${config.llm.model}` : config.llm.provider;
  }

  private get(): Promise<ModelProvider> {
    this.inner ??= createModelProvider(this.config);
    // A failed creation (e.g. missing API key) is retried on the next question.
    this.inner.catch(() => (this.inner = undefined));
    return this.inner;
  }

  async run(input: Parameters<ModelProvider["run"]>[0]) {
    return (await this.get()).run(input);
  }

  async close(): Promise<void> {
    if (this.inner) await (await this.inner.catch(() => undefined))?.close();
  }
}
