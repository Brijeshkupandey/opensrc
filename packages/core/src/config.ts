import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { AgentPack } from "./pack.js";
import { loadPolicy, PrivacyMode, stricterPrivacy, type SecurityPolicy } from "./policy.js";

/** Root of the @asksafe/core package (folder containing package.json). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const loadedEnvFiles = new Set<string>();

/** Load `.env` from a folder once (does not override variables already set). */
export function loadEnvFile(dir = process.cwd()): void {
  const file = path.join(dir, ".env");
  if (loadedEnvFiles.has(file)) return;
  loadedEnvFiles.add(file);
  if (existsSync(file)) process.loadEnvFile(file);
}

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const intWithDefault = (d: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(d));

/** SQL dialects the engine knows how to prompt for and guard. */
export const DIALECTS = [
  "sqlite",
  "postgres",
  "oracle",
  "mysql",
  "sqlserver",
  "snowflake",
  "bigquery",
] as const;
export type Dialect = (typeof DIALECTS)[number];

const EnvSchema = z.object({
  ASKSAFE_DB: z.preprocess(emptyToUndefined, z.string().default("sqlite")),
  SQL_DIALECT: z.preprocess(emptyToUndefined, z.enum(DIALECTS).optional()),
  SQLITE_PATH: optionalString,
  DATABASE_URL: optionalString,
  DB_USER: optionalString,
  DB_PASSWORD: optionalString,
  DB_CONNECT_STRING: optionalString,
  DB_SCHEMA: optionalString,
  DB_POOL_MAX: intWithDefault(4),
  SEMANTIC_MODEL: optionalString,
  LLM_PROVIDER: z.preprocess(emptyToUndefined, z.string().default("openai")),
  LLM_MODEL: optionalString,
  LLM_BASE_URL: optionalString,
  LLM_API_KEY: optionalString,
  OPENAI_API_KEY: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  GITHUB_TOKEN: optionalString,
  AGENT_MAX_ROWS: intWithDefault(1000),
  AGENT_MODEL_RESULT_ROWS: intWithDefault(50),
  AGENT_QUERY_TIMEOUT_MS: intWithDefault(60_000),
  AGENT_MAX_TOOL_CALLS: intWithDefault(20),
  AGENT_MAX_SQL_ATTEMPTS: intWithDefault(3),
  AGENT_TODAY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "AGENT_TODAY must be YYYY-MM-DD")
      .optional(),
  ),
  AGENT_DATA_DIR: z.preprocess(emptyToUndefined, z.string().default(".data")),
  AGENT_PRIVACY_MODE: z.preprocess(emptyToUndefined, PrivacyMode.optional()),
  POLICY_FILE: optionalString,
});

/** Which database to connect to. `kind` selects the adapter (built in: "sqlite"; plug-ins: "postgres", "oracle", …). */
export interface DatabaseConfig {
  kind: string;
  /** SQLite file, or the Redis mapping file (redis-tables.yaml). */
  path?: string;
  /** Connection URL (Postgres and other URL-based adapters). */
  url?: string;
  user?: string;
  password?: string;
  /** Oracle Easy Connect string or TNS alias. */
  connectString?: string;
  /** Schema that owns the tables (default: the connected user's). */
  schema?: string;
  poolMax?: number;
}

/** Which AI model provider to use. `provider` selects it (built in: "openai", "anthropic"; plug-in: "copilot"). */
export interface LlmConfig {
  provider: string;
  model?: string;
  /** API endpoint for OpenAI-compatible or Anthropic providers (Azure OpenAI, Ollama, LM Studio, gateways). */
  baseUrl?: string;
  apiKey?: string;
  /** GitHub token for the Copilot provider (optional; it can use the signed-in Copilot CLI). */
  githubToken?: string;
}

export interface AgentConfig {
  database: DatabaseConfig;
  dialect: Dialect;
  semanticModelPath: string;
  llm: LlmConfig;
  limits: {
    maxRows: number;
    modelResultRows: number;
    queryTimeoutMs: number;
    maxToolCalls: number;
    maxSqlAttempts: number;
  };
  /** Fixed "today" as YYYY-MM-DD, or undefined for the real date. */
  today?: string;
  dataDir: string;
  /** Administrator security policy (cannot be loosened by user settings). */
  policy: SecurityPolicy;
  /** Privacy mode chosen by the user; the effective mode is the stricter of this and policy.privacyMode. */
  privacyMode: PrivacyMode;
}

export interface LoadConfigOptions {
  /** Read environment variables / .env (default true). Embedding hosts pass false and give full config. */
  fromEnv?: boolean;
  /** Pack whose defaults (vocabulary file, database file, folder for .env and .data) apply. */
  pack?: Pick<AgentPack, "id" | "rootDir" | "semanticModelPath">;
}

/**
 * Database kinds whose queries run in another dialect. Redis has no SQL: its adapter copies the mapped keys
 * into a SQLite snapshot, so the AI writes SQLite.
 */
const KIND_DIALECTS: Record<string, Dialect> = { redis: "sqlite" };

/** The dialect a database kind speaks, unless configured explicitly. */
export function dialectFor(database: Pick<DatabaseConfig, "kind">, explicit?: Dialect): Dialect {
  if (explicit) return explicit;
  if ((DIALECTS as readonly string[]).includes(database.kind)) return database.kind as Dialect;
  const mapped = KIND_DIALECTS[database.kind];
  if (mapped) return mapped;
  throw new Error(
    `Unknown SQL dialect for database kind "${database.kind}". Set SQL_DIALECT to one of: ${DIALECTS.join(", ")}.`,
  );
}

/** Build the configuration from environment variables (and `.env`), with optional overrides. */
export function loadConfig(overrides: Partial<AgentConfig> = {}, opts: LoadConfigOptions = {}): AgentConfig {
  // Hosts such as the desktop app pass every setting explicitly and ignore environment variables / .env.
  const fromEnv = opts.fromEnv ?? true;
  const baseDir = opts.pack?.rootDir ?? process.cwd();
  const resolve = (p: string) => (path.isAbsolute(p) ? p : path.join(baseDir, p));
  if (fromEnv) loadEnvFile(baseDir);
  const env = EnvSchema.parse(fromEnv ? process.env : {});
  const provider = env.LLM_PROVIDER;
  const apiKey =
    env.LLM_API_KEY ??
    (provider === "anthropic"
      ? env.ANTHROPIC_API_KEY
      : provider === "openai"
        ? env.OPENAI_API_KEY
        : undefined);
  const database: DatabaseConfig = {
    kind: env.ASKSAFE_DB,
    path: resolve(env.SQLITE_PATH ?? `.data/${opts.pack?.id ?? "dev"}.db`),
    url: env.DATABASE_URL,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    connectString: env.DB_CONNECT_STRING,
    schema: env.DB_SCHEMA,
    poolMax: env.DB_POOL_MAX,
  };
  const mergedDb: DatabaseConfig = { ...database, ...overrides.database };
  const base: AgentConfig = {
    database: mergedDb,
    dialect: overrides.dialect ?? dialectFor(mergedDb, env.SQL_DIALECT),
    semanticModelPath: env.SEMANTIC_MODEL
      ? resolve(env.SEMANTIC_MODEL)
      : (opts.pack?.semanticModelPath ?? resolve("vocabulary.yaml")),
    llm: {
      provider,
      model: env.LLM_MODEL,
      baseUrl: env.LLM_BASE_URL,
      apiKey,
      githubToken: env.GITHUB_TOKEN,
    },
    limits: {
      maxRows: env.AGENT_MAX_ROWS,
      modelResultRows: env.AGENT_MODEL_RESULT_ROWS,
      queryTimeoutMs: env.AGENT_QUERY_TIMEOUT_MS,
      maxToolCalls: env.AGENT_MAX_TOOL_CALLS,
      maxSqlAttempts: env.AGENT_MAX_SQL_ATTEMPTS,
    },
    today: env.AGENT_TODAY,
    dataDir: resolve(env.AGENT_DATA_DIR),
    policy: loadPolicy(env.POLICY_FILE ? resolve(env.POLICY_FILE) : undefined),
    privacyMode: env.AGENT_PRIVACY_MODE ?? "full",
  };
  return {
    ...base,
    ...overrides,
    database: mergedDb,
    dialect: base.dialect,
    llm: { ...base.llm, ...overrides.llm },
    limits: { ...base.limits, ...overrides.limits },
    policy: overrides.policy ?? base.policy,
  };
}

/** The privacy mode actually applied: the stricter of the user's choice and the policy minimum. */
export function effectivePrivacy(config: Pick<AgentConfig, "policy" | "privacyMode">): PrivacyMode {
  return stricterPrivacy(config.privacyMode, config.policy.privacyMode);
}

/** Today's date as YYYY-MM-DD (local time), honouring AGENT_TODAY. */
export function todayIso(config?: Pick<AgentConfig, "today">): string {
  if (config?.today) return config.today;
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
