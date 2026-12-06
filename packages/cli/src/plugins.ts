/**
 * The CLI ships the Postgres adapter, and the Oracle adapter and Copilot provider as optional
 * dependencies. Load the one a project needs before the engine looks it up.
 */
import { registeredDataSources, registeredProviders, type AgentConfig } from "@asksafe/core";

const tryImport = async (spec: string): Promise<boolean> => {
  try {
    await import(spec);
    return true;
  } catch {
    return false;
  }
};

export async function ensurePlugins(config: Pick<AgentConfig, "database" | "llm">): Promise<void> {
  const kind = config.database.kind;
  if (!registeredDataSources().includes(kind) && /^[a-z][a-z0-9-]{0,40}$/.test(kind))
    await tryImport(`@asksafe/db-${kind}`);
  const provider = config.llm.provider;
  if (!registeredProviders().includes(provider) && /^[a-z][a-z0-9-]{0,40}$/.test(provider))
    await tryImport(`@asksafe/provider-${provider}`);
}
