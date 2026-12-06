# AI providers

| Provider    | Package                       | Settings                                                  |
| ----------- | ----------------------------- | --------------------------------------------------------- |
| `openai`    | built in                      | Any OpenAI-compatible Chat Completions endpoint with tool calling |
| `anthropic` | built in                      | Anthropic Messages API                                    |
| `copilot`   | `@asksafe/provider-copilot`   | GitHub Copilot via `@github/copilot-sdk`                  |

The provider is created on the first question, so commands that need no AI (`sql`, `validate`, `eval
--reference-only`, the MCP tools used by your editor's own AI) work without one.

## Examples (`ai:` in asksafe.yaml)

```yaml
# OpenAI                         .env: OPENAI_API_KEY=…
ai: { provider: openai, model: gpt-4.1, apiKey: "${OPENAI_API_KEY:-}" }

# Azure OpenAI (v1 endpoint)     .env: LLM_API_KEY=…
ai: { provider: openai, model: my-deployment, baseUrl: https://my-resource.openai.azure.com/openai/v1, apiKey: "${LLM_API_KEY}" }

# Local: Ollama, LM Studio, vLLM (no key)
ai: { provider: openai, model: llama3.1, baseUrl: http://localhost:11434/v1 }

# Anthropic                      .env: ANTHROPIC_API_KEY=…
ai: { provider: anthropic, model: claude-sonnet-5-5, apiKey: "${ANTHROPIC_API_KEY:-}" }

# GitHub Copilot (run `copilot login` once, or set GITHUB_TOKEN)
ai: { provider: copilot }
```

Pick a model that supports tool (function) calling. Small local models may need more `maxSqlAttempts`.

## What the model sees

- The pack's role and domain notes, the approved vocabulary summary, today's date and exact date ranges, and
  the SQL dialect rules.
- Tool results. In `full` privacy mode up to `modelResultRows` result rows; in `summary` mode column statistics
  (totals, min/max, distinct counts) and no rows; in `metadata` mode column names and row counts only. Users
  always see the full result in the app.
- Never: sensitive columns, rows outside the user's entitlements, connection details or secrets.

Restrict endpoints with the policy's `allowedProviders` and `allowedBaseUrls` (the provider's default endpoint
is checked too).

## Writing a provider

```ts
import { registerProvider, type ModelProvider } from "@asksafe/core";

class MyProvider implements ModelProvider {
  readonly name = "myai:model";
  async run({ system, history, question, tools, callTool, shouldStop, maxSteps, timeoutMs }) {
    // Loop: send messages + tools to your model; for every tool call, `await callTool(name, args)` and
    // send the JSON result back; stop when shouldStop() is true or the model answers without tool calls.
    return { text: "…" };
  }
  async close() {}
}

registerProvider("myai", async (llm, config) => new MyProvider(), "https://api.myai.example/v1");
```

Publish it as `@asksafe/provider-myai` (loaded automatically for `provider: myai`) or list it under `plugins:`.
