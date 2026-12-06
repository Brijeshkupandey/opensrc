/**
 * A project file (`asksafe.yaml`) ties a pack to a database, an AI provider and a policy:
 *
 *   pack: ./packs/sales
 *   database:
 *     kind: postgres
 *     url: ${DATABASE_URL}
 *     schema: sales
 *   ai:
 *     provider: openai
 *     model: gpt-4.1
 *     apiKey: ${OPENAI_API_KEY}
 *   policy: ./policy.json
 *
 * Paths are relative to the file. `${NAME}` is replaced with the environment variable NAME
 * (`${NAME:-default}` gives a default). Keep secrets in environment variables or `.env`, never in the file.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { DIALECTS, loadEnvFile, type AgentConfig } from "./config.js";
import { loadPack, type AgentPack } from "./pack.js";
import { loadPolicy, PrivacyMode } from "./policy.js";

export const PROJECT_FILE = "asksafe.yaml";

export const ProjectFile = z
  .object({
    pack: z.string().min(1),
    database: z
      .object({
        kind: z.string().min(1),
        path: z.string().optional(),
        url: z.string().optional(),
        user: z.string().optional(),
        password: z.string().optional(),
        connectString: z.string().optional(),
        schema: z.string().optional(),
        poolMax: z.number().int().positive().max(64).optional(),
      })
      .strict()
      .optional(),
    dialect: z.enum(DIALECTS).optional(),
    ai: z
      .object({
        provider: z.string().min(1),
        model: z.string().optional(),
        baseUrl: z.string().optional(),
        apiKey: z.string().optional(),
        githubToken: z.string().optional(),
      })
      .strict()
      .optional(),
    policy: z.string().optional(),
    dataDir: z.string().optional(),
    privacyMode: PrivacyMode.optional(),
    today: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    limits: z
      .object({
        maxRows: z.number().int().positive().optional(),
        modelResultRows: z.number().int().positive().optional(),
        queryTimeoutMs: z.number().int().positive().optional(),
        maxToolCalls: z.number().int().positive().optional(),
        maxSqlAttempts: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    /** Plug-in packages to load, e.g. ["@asksafe/db-postgres"]. Adapters named by kind load automatically. */
    plugins: z.array(z.string()).default([]),
  })
  .strict();
export type ProjectFile = z.infer<typeof ProjectFile>;

export interface Project {
  /** Absolute path of the project file. */
  file: string;
  dir: string;
  pack: AgentPack;
  /** Settings to pass as `config` to DataAgent.create / loadConfig. */
  config: Partial<AgentConfig>;
  /** Fields that hold a literal secret instead of an environment reference (for warnings). */
  literalSecrets: string[];
}

/** Replace ${NAME} and ${NAME:-default} with environment values. Unset without default → error. */
export function interpolateEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (def !== undefined) return def;
    throw new Error(`Environment variable ${name} is not set (used in ${PROJECT_FILE}).`);
  });
}

function interpolateAll(v: unknown): unknown {
  if (typeof v === "string") return interpolateEnv(v);
  if (Array.isArray(v)) return v.map(interpolateAll);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, interpolateAll(x)]));
  return v;
}

/**
 * Import a plug-in package (or a local module path) as seen from the project folder, falling back to
 * normal resolution (packages installed next to the AskSafe CLI).
 */
export async function importPlugin(
  spec: string,
  fromDir: string,
  fallback: (spec: string) => Promise<unknown> = (x) => import(x),
): Promise<void> {
  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    await import(pathToFileURL(path.resolve(fromDir, spec)).href);
    return;
  }
  let resolved: string | undefined;
  try {
    resolved = createRequire(path.join(fromDir, "package.json")).resolve(spec);
  } catch {
    // not installed in the project; try the CLI's own dependencies below
  }
  try {
    await (resolved ? import(pathToFileURL(resolved).href) : fallback(spec));
  } catch (err) {
    throw new Error(
      `Could not load plug-in "${spec}": ${(err as Error).message}. Install it with: npm install ${spec}`,
    );
  }
}

/** Find the project file: an explicit path, or asksafe.yaml in the folder or its parents. */
export function findProjectFile(start = process.cwd(), explicit?: string): string | undefined {
  if (explicit) {
    const p = path.resolve(explicit);
    return existsSync(p) && !p.endsWith(".yaml") && !p.endsWith(".yml") ? path.join(p, PROJECT_FILE) : p;
  }
  let dir = path.resolve(start);
  for (;;) {
    const f = path.join(dir, PROJECT_FILE);
    if (existsSync(f)) return f;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** Load and validate a project file, its pack, its policy and plug-ins. */
export interface LoadProjectOptions {
  /** Import a plug-in not installed in the project folder (hosts pass their own import so their dependencies resolve). */
  importPlugin?: (spec: string) => Promise<unknown>;
}

export async function loadProject(file: string, opts: LoadProjectOptions = {}): Promise<Project> {
  const abs = path.resolve(file);
  if (!existsSync(abs)) throw new Error(`Project file not found: ${abs}`);
  const dir = path.dirname(abs);
  loadEnvFile(dir);
  let raw: unknown;
  try {
    raw = parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`${abs} is not valid YAML: ${(err as Error).message}`);
  }
  const literalSecrets: string[] = [];
  const r0 = raw as { database?: Record<string, unknown>; ai?: Record<string, unknown> } | null;
  for (const [section, key] of [
    ["database", "password"],
    ["database", "url"],
    ["ai", "apiKey"],
    ["ai", "githubToken"],
  ] as const) {
    const v = r0?.[section]?.[key];
    if (typeof v !== "string" || v.includes("${")) continue;
    // A URL without a password is not a secret.
    if (key === "url" && !/:\/\/[^/:@]+:[^@]+@/.test(v)) continue;
    literalSecrets.push(`${section}.${key}`);
  }
  const parsed = ProjectFile.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `${abs} is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  const p = interpolateAll(parsed.data) as ProjectFile;
  const resolve = (x: string) => (path.isAbsolute(x) ? x : path.join(dir, x));

  for (const plugin of p.plugins) await importPlugin(plugin, dir, opts.importPlugin);

  const pack = await loadPack(resolve(p.pack));
  const config: Partial<AgentConfig> = {
    dataDir: resolve(p.dataDir ?? ".asksafe"),
  };
  if (p.database) {
    config.database = { ...p.database, path: p.database.path ? resolve(p.database.path) : undefined };
    if (p.database.kind === "sqlite" && !p.database.path)
      config.database.path = resolve(`.asksafe/${pack.id}.db`);
  }
  if (p.dialect) config.dialect = p.dialect;
  if (p.ai) config.llm = { ...p.ai };
  if (p.policy) {
    // An explicitly configured policy must exist: a missing file must not silently mean "defaults".
    if (!existsSync(resolve(p.policy))) throw new Error(`Policy file not found: ${resolve(p.policy)}`);
    config.policy = loadPolicy(resolve(p.policy));
  }
  if (p.privacyMode) config.privacyMode = p.privacyMode;
  if (p.today) config.today = p.today;
  if (p.limits) config.limits = p.limits as AgentConfig["limits"];
  return { file: abs, dir, pack, config, literalSecrets };
}
