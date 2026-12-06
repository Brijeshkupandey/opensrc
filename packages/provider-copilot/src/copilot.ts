/**
 * GitHub Copilot SDK provider.
 *
 * - Authentication: the logged-in GitHub Copilot user on this machine (default) or COPILOT_GITHUB_TOKEN.
 * - Isolation: the session may use ONLY the agent's custom tools (availableTools = custom:<name>);
 *   built-in shell/file/web tools are disabled and any other permission request is denied.
 * - One Copilot session per question; conversation memory is owned by the agent, not by Copilot.
 */
import { mkdirSync } from "node:fs";
import type * as CopilotSdk from "@github/copilot-sdk";
import type { CopilotClient, Tool } from "@github/copilot-sdk";
import {
  SUBMIT_NUDGE,
  ModelProviderError,
  type ChatTurn,
  type ModelProvider,
  type ProviderRunInput,
  type ProviderRunOutput,
} from "@asksafe/core";

export interface CopilotProviderOptions {
  model?: string;
  githubToken?: string;
  /** Sandbox working directory for the Copilot runtime (no project files there). */
  workDir: string;
}

export class CopilotProvider implements ModelProvider {
  readonly name: string;
  private client?: CopilotClient;
  private starting?: Promise<CopilotClient>;
  private sdk?: typeof CopilotSdk;

  constructor(private readonly opts: CopilotProviderOptions) {
    this.name = `copilot${opts.model ? `:${opts.model}` : ""}`;
    mkdirSync(opts.workDir, { recursive: true });
  }

  private async getClient(): Promise<CopilotClient> {
    if (this.client) return this.client;
    this.starting ??= (async () => {
      // Loaded lazily so the agent works with other providers even where the Copilot runtime is unavailable.
      try {
        this.sdk = await import("@github/copilot-sdk");
      } catch (err) {
        this.starting = undefined;
        throw new ModelProviderError(`GitHub Copilot SDK is not available: ${(err as Error).message}`);
      }
      const client = new this.sdk.CopilotClient({
        workingDirectory: this.opts.workDir,
        logLevel: "error",
        ...(this.opts.githubToken ? { gitHubToken: this.opts.githubToken } : {}),
      });
      try {
        await client.start();
      } catch (err) {
        this.starting = undefined;
        throw new ModelProviderError(
          `Could not start GitHub Copilot: ${(err as Error).message}. Sign in with the GitHub Copilot CLI (run "copilot login") or set COPILOT_GITHUB_TOKEN.`,
        );
      }
      this.client = client;
      return client;
    })();
    return this.starting;
  }

  async run(input: ProviderRunInput): Promise<ProviderRunOutput> {
    const client = await this.getClient();
    const { defineTool } = this.sdk!;
    let steps = 0;
    let session: Awaited<ReturnType<CopilotClient["createSession"]>> | undefined;

    const tools: Tool[] = input.tools.map((t) =>
      defineTool(t.name, {
        description: t.description,
        parameters: t.parameters,
        skipPermission: true,
        defer: "never",
        isTerminal: t.terminal,
        handler: async (args: unknown) => {
          steps++;
          if (steps > input.maxSteps) {
            void session?.abort();
            return JSON.stringify({ error: "Step limit reached." });
          }
          const out = await input.callTool(t.name, args);
          if (input.shouldStop()) setTimeout(() => void session?.abort().catch(() => undefined), 50);
          return out;
        },
      }),
    );

    try {
      session = await client.createSession({
        ...(this.opts.model ? { model: this.opts.model } : {}),
        tools,
        availableTools: input.tools.map((t) => `custom:${t.name}`),
        systemMessage: { mode: "replace", content: input.system },
        workingDirectory: this.opts.workDir,
        onPermissionRequest: () => ({ kind: "denied-no-approval-rule-and-could-not-request-from-user" }),
      });
    } catch (err) {
      throw new ModelProviderError(`Could not create a Copilot session: ${(err as Error).message}`);
    }

    let lastText: string | undefined;
    const off = session.on("assistant.message", (event) => {
      const content = (event as { data?: { content?: string } }).data?.content;
      if (content) lastText = content;
    });
    try {
      const reply = await session.sendAndWait(
        { prompt: renderPrompt(input.history, input.question) },
        input.timeoutMs,
      );
      let content = (reply as { data?: { content?: string } } | undefined)?.data?.content;
      // Models occasionally stop after running the query without submitting the final answer: nudge once.
      if (!input.shouldStop() && steps > 0 && input.tools.some((t) => t.name === "submit_answer")) {
        const again = await session.sendAndWait({ prompt: SUBMIT_NUDGE }, input.timeoutMs);
        content = (again as { data?: { content?: string } } | undefined)?.data?.content ?? content;
      }
      return { text: content || lastText };
    } catch (err) {
      if (input.shouldStop()) return { text: lastText }; // aborted after the final answer — expected
      const msg = (err as Error).message;
      const hint = /token|auth|login|HMAC/i.test(msg)
        ? ' — sign in to GitHub Copilot on this machine (install the Copilot CLI: "npm i -g @github/copilot", then run "copilot login") or set COPILOT_GITHUB_TOKEN.'
        : "";
      throw new ModelProviderError(`Copilot request failed: ${msg}${hint}`);
    } finally {
      off();
      await session.disconnect().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.client) await this.client.stop().catch(() => undefined);
    this.client = undefined;
  }
}

/** Earlier turns are passed as a transcript (the agent owns memory; each Copilot session is fresh). */
function renderPrompt(history: ChatTurn[], question: string): string {
  if (history.length === 0) return question;
  const transcript = history
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content}`)
    .join("\n\n");
  return `Conversation so far:\n\n${transcript}\n\n---\nNew question from the user: ${question}`;
}
