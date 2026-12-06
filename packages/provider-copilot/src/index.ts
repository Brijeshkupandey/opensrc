/**
 * @asksafe/provider-copilot — GitHub Copilot as the AI model provider (via @github/copilot-sdk).
 *
 * Importing this package registers the provider "copilot". Sign in once with `copilot login`,
 * or set GITHUB_TOKEN. LLM_MODEL is optional (Copilot's default model is used otherwise).
 */
import path from "node:path";
import { registerProvider } from "@asksafe/core";
import { CopilotProvider } from "./copilot.js";

export { CopilotProvider, type CopilotProviderOptions } from "./copilot.js";

registerProvider(
  "copilot",
  async (llm, config) =>
    new CopilotProvider({
      model: llm.model,
      githubToken: llm.githubToken,
      workDir: path.join(config.dataDir, "copilot-sandbox"),
    }),
);
