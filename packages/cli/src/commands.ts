/**
 * Commands that work on a project (asksafe.yaml): ask, chat, history, show, tables, describe, search, sql,
 * validate, prompt, doctor, mcp, serve, seed, eval, whoami, audit-verify.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  bold,
  buildSystemPrompt,
  createDataSource,
  createModelProvider,
  cyan,
  DataAgent,
  describeColumns,
  dim,
  effectivePrivacy,
  green,
  loadConfig,
  red,
  renderResponse,
  renderTable,
  runEval,
  SemanticModel,
  todayIso,
  validateModelAgainstDatabase,
  verifyAuditFolder,
  yellow,
  type AgentConfig,
  type Project,
} from "@asksafe/core";
import type { IdentityOption } from "@asksafe/server";
import { chat, renderHistory, renderTranscript } from "./chat.js";
import { VERSION } from "./version.js";

export const PROJECT_HELP = `Project commands (run inside a folder with asksafe.yaml, or pass --project <file>):
  ask "<question>"      Ask one question (--sql shows the SQL, --json prints the full response)
  chat                  Interactive chat with saved history (type /help inside; --resume continues)
  history               List saved conversations (--search <text>)
  show <number|id>      Print a saved conversation
  tables                List tables the database user can see, and which the pack approves
  describe <table>      Show the approved columns of a table
  search "<words>"      Search business terms in the vocabulary
  sql "<query>"         Run a SELECT through the same guard and row security (developer tool)
  validate              Check the vocabulary against the database
  prompt                Print the system prompt sent to the AI model
  doctor                Check Node.js, configuration, database, vocabulary and AI provider
  whoami                Show your user name and what data you are entitled to
  audit-verify          Check the audit log's hash chain (tamper evidence)
  eval                  Run the golden questions (--reference-only, --only a,b, --category c, -v)
  seed                  Build the pack's demo SQLite database (--today YYYY-MM-DD, --out <file>)
  mcp                   Run as an MCP server for AI assistants (stdio)
  serve                 Run the REST API (--port 8787, --host 127.0.0.1); --ui also serves the browser chat app`;

/** The signed-in user. --user is honoured only when the policy allows identity override (testing). */
export function resolveUser(config: Pick<AgentConfig, "policy">, requested?: string): string {
  const me = os.userInfo().username;
  if (!requested || requested.toUpperCase() === me.toUpperCase()) return me;
  if (!config.policy.allowIdentityOverride)
    throw new Error(
      `--user is not allowed: the security policy does not permit acting as another user (allowIdentityOverride is off).`,
    );
  return requested;
}

export async function runProjectCommand(project: Project, args: string[]): Promise<number> {
  const { pack } = project;
  const overrides = project.config;
  const [command, ...restArgs] = args;
  if (command === "eval") return runEval(pack, restArgs, overrides);

  const { positionals, values } = parseArgs({
    args: restArgs,
    allowPositionals: true,
    options: {
      today: { type: "string" },
      out: { type: "string" },
      sql: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      session: { type: "string" },
      resume: { type: "boolean", default: false },
      search: { type: "string" },
      user: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      ui: { type: "boolean", default: false },
    },
  });
  const arg = positionals.join(" ").trim();
  const config = () => loadConfig(overrides, { pack });
  const agent = () => DataAgent.create({ pack, config: overrides });
  const user = () => resolveUser(config(), values.user);
  const model = (c: AgentConfig) => SemanticModel.load(c.semanticModelPath, c.dialect, todayIso(c));

  switch (command) {
    case "ask": {
      if (!arg) return fail('Usage: asksafe ask "<question>"');
      const userId = user();
      const a = await agent();
      try {
        const res = await a.ask({ question: arg, sessionId: values.session, userId });
        console.log(
          values.json ? JSON.stringify(res, null, 2) : renderResponse(res, { showSql: values.sql }),
        );
        if (!values.json)
          console.log(dim(`Session: ${res.sessionId}  (continue with --session ${res.sessionId})`));
        return res.status === "error" ? 1 : 0;
      } finally {
        await a.close();
      }
    }

    case "chat":
      return chat({
        pack,
        config: overrides,
        sessionId: values.session,
        userId: user(),
        showSql: values.sql,
        resume: values.resume,
      });

    case "history": {
      const userId = user();
      const a = await agent();
      try {
        const list = await a.listConversations({ userId, search: values.search, limit: 50 });
        if (values.json) console.log(JSON.stringify(list, null, 2));
        else {
          console.log(renderHistory(list));
          if (list.length)
            console.log(dim("\nOpen one with: asksafe chat --session <id>  or  asksafe show <number>"));
        }
        return 0;
      } finally {
        await a.close();
      }
    }

    case "show": {
      if (!arg) return fail("Usage: asksafe show <number|id>");
      const userId = user();
      const a = await agent();
      try {
        const list = await a.listConversations({ userId, limit: 50 });
        const n = Number(arg);
        const id = Number.isInteger(n) && n >= 1 && n <= list.length ? list[n - 1]!.id : arg;
        const conv = await a.getConversation(id, userId);
        if (!conv) return fail("Conversation not found.");
        console.log(values.json ? JSON.stringify(conv, null, 2) : renderTranscript(conv, values.sql));
        return 0;
      } finally {
        await a.close();
      }
    }

    case "tables": {
      const c = config();
      const ds = await createDataSource(c);
      try {
        const m = model(c);
        for (const t of await ds.listTables()) {
          const e = m.entity(t);
          console.log(
            `${e ? green("✔") : dim("·")} ${t.padEnd(28)} ${e ? e.label : dim("(not in the vocabulary — not available to the assistant)")}`,
          );
        }
        return 0;
      } finally {
        await ds.close();
      }
    }

    case "describe": {
      if (!arg) return fail("Usage: asksafe describe <TABLE>");
      const e = model(config()).entity(arg);
      if (!e) return fail(`"${arg}" is not in the vocabulary.`);
      console.log(`${bold(e.table)} — ${e.label}\n${dim(e.description.trim())}\n`);
      for (const c of e.columns)
        console.log(
          `  ${c.sensitive ? red("🔒") : " "} ${c.name.padEnd(28)} ${c.label.padEnd(26)} ${dim(c.description)}`,
        );
      return 0;
    }

    case "search": {
      if (!arg) return fail('Usage: asksafe search "<business words>"');
      for (const h of model(config()).search(arg)) {
        const where = h.kind === "column" ? `${h.table}.${h.name}` : h.name;
        console.log(`${cyan(h.kind.padEnd(7))} ${where.padEnd(34)} ${h.label}  ${dim(`score ${h.score}`)}`);
        if (h.kind === "metric" || h.kind === "filter") console.log(dim(`        ${h.expression}`));
      }
      return 0;
    }

    case "sql": {
      if (!arg) return fail('Usage: asksafe sql "<SELECT ...>"');
      const userId = user();
      const a = await agent();
      try {
        const r = await a.rerun(arg, { userId });
        console.log(renderTable(describeColumns(r.columns, r.rows, a.model), r.rows, 50));
        console.log(dim(`${r.rowCount} rows${r.truncated ? " (truncated)" : ""} in ${r.elapsedMs} ms`));
        return 0;
      } catch (err) {
        return fail((err as Error).message);
      } finally {
        await a.close();
      }
    }

    case "validate":
    case "validate-model": {
      const c = config();
      const m = model(c);
      const ds = await createDataSource(c);
      try {
        const problems = await validateModelAgainstDatabase(m, ds);
        if (problems.length) return fail(`Vocabulary problems:\n  - ${problems.join("\n  - ")}`);
        console.log(
          green(
            `✔ Vocabulary "${m.data.name}" matches ${ds.description}: ${m.tables.length} tables, ${m.data.metrics.length} metrics, ${m.data.filters.length} filters.`,
          ),
        );
        return 0;
      } finally {
        await ds.close();
      }
    }

    case "prompt": {
      const c = config();
      console.log(
        buildSystemPrompt(model(c), {
          today: todayIso(c),
          maxRows: c.limits.maxRows,
          maxSqlAttempts: c.limits.maxSqlAttempts,
          role: pack.role,
          domainNotes: pack.domainNotes,
          privacy: effectivePrivacy(c),
          rowSecurity:
            pack.security && c.policy.enforceEntitlements ? { keyLabel: pack.security.keyLabel } : undefined,
        }),
      );
      return 0;
    }

    case "doctor":
      return doctor(project);

    case "mcp": {
      const { startMcpServer } = await import("@asksafe/mcp");
      await startMcpServer(pack, { config: overrides, version: VERSION });
      return new Promise<number>(() => undefined); // runs until the client disconnects
    }

    case "serve": {
      const { startServer } = await import("@asksafe/server");
      const port = Number(values.port ?? process.env.PORT ?? 8787);
      const host = values.host ?? process.env.HOST ?? "127.0.0.1";
      if (!Number.isInteger(port) || port < 0 || port > 65535) return fail(`Invalid port ${values.port}`);
      let identity;
      try {
        identity = identityFromEnv(process.env);
      } catch (err) {
        return fail((err as Error).message);
      }
      if (identity === "os-user" && !isLoopback(host))
        return fail(
          `Refusing to listen on ${host} with every request running as ${os.userInfo().username}. ` +
            "Set ASKSAFE_JWT_SECRET, ASKSAFE_JWT_PUBLIC_KEY_FILE or ASKSAFE_PROXY_SECRET to identify callers, or use --host 127.0.0.1.",
        );
      const corsOrigins = (process.env.ASKSAFE_CORS_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean);
      let staticDir: string | undefined;
      if (values.ui) {
        staticDir = fileURLToPath(new URL("../web", import.meta.url));
        if (!existsSync(path.join(staticDir, "index.html")))
          return fail("The browser UI is not built. Run: pnpm --filter @asksafe/web build");
      }
      const server = await startServer({
        pack,
        config: overrides,
        port,
        host,
        identity,
        corsOrigins,
        staticDir,
      });
      console.log(
        green(`✔ ${pack.productName} API listening on ${server.url} (identity: ${server.identity})`),
      );
      if (staticDir) console.log(green(`✔ Open ${server.url}/ in your browser`));
      console.log(
        dim("  GET /api/health · GET /api/info · POST /api/ask · GET /api/conversations · POST /api/export"),
      );
      const stop = async () => {
        await server.close();
        process.exit(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return new Promise<number>(() => undefined);
    }

    case "seed": {
      if (!pack.seed) return fail(`Pack ${pack.id} has no demo database.`);
      const c = config();
      if (c.database.kind !== "sqlite" && !values.out)
        return fail("seed builds a SQLite database; pass --out <file> or set database.kind to sqlite.");
      const me = os.userInfo().username;
      const out = values.out ? path.resolve(values.out) : c.database.path!;
      const r = pack.seed(out, values.today ?? todayIso(c), { grantAllTo: [me] });
      console.log(`Seeded ${r.path}`);
      console.log(`  Date range : ${r.start} → ${r.end}`);
      for (const [t, n] of Object.entries(r.counts)) console.log(`  ${t.padEnd(24)} ${n.toLocaleString()}`);
      console.log(dim(`Demo access: ${me.toUpperCase()} may see all data in this demo database.`));
      return 0;
    }

    case "whoami": {
      const userId = user();
      const a = await agent();
      try {
        const ent = await a.entitlements(userId);
        console.log(`User: ${bold(ent.userId)}`);
        console.log(`Privacy mode: ${a.privacy}`);
        if (!a.rowSecurityActive) console.log(dim("Row security: not active (all data visible)."));
        else if (ent.all) console.log(green(`Entitled to: all ${pack.security!.keyLabel} values`));
        else if (ent.keys.length)
          console.log(`Entitled to ${pack.security!.keyLabel}: ${ent.keys.join(", ")}`);
        else console.log(red(`Not entitled to any ${pack.security!.keyLabel}.`));
        return 0;
      } finally {
        await a.close();
      }
    }

    case "audit-verify": {
      const results = verifyAuditFolder(path.join(config().dataDir, "audit"));
      if (!results.length) console.log(dim("No audit files yet."));
      for (const r of results)
        console.log(
          r.ok
            ? `${green("✔")} ${path.basename(r.file)} ${dim(`${r.lines} entries, chain intact`)}`
            : `${red("✖")} ${path.basename(r.file)} broken at line ${r.brokenAt}: ${r.reason}`,
        );
      return results.every((r) => r.ok) ? 0 : 1;
    }

    default:
      return fail(`Unknown command "${command}". Run asksafe help.`);
  }
}

async function doctor(project: Project): Promise<number> {
  const { pack } = project;
  let ok = true;
  const pass = (m: string) => console.log(`${green("✔")} ${m}`);
  const warn = (m: string) => console.log(`${yellow("!")} ${m}`);
  const bad = (m: string) => {
    ok = false;
    console.log(`${red("✖")} ${m}`);
  };

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! > 22 || (major === 22 && minor! >= 13)) pass(`Node.js ${process.versions.node}`);
  else bad(`Node.js ${process.versions.node} — version 22.13 or newer is required`);

  pass(`Project ${project.file} (pack "${pack.id}")`);
  for (const s of project.literalSecrets)
    warn(
      `${s} is written directly in ${path.basename(project.file)}; use \${ENV_VAR} and keep secrets in .env`,
    );

  let config: AgentConfig;
  try {
    config = loadConfig(project.config, { pack });
    pass(
      `Configuration (database: ${config.database.kind}, dialect: ${config.dialect}, AI provider: ${config.llm.provider})`,
    );
  } catch (err) {
    bad(`Configuration: ${(err as Error).message}`);
    return 1;
  }
  if (config.policy.allowIdentityOverride)
    warn("Policy allows acting as another user (allowIdentityOverride) — use for testing only");
  if (!config.policy.enforceEntitlements && pack.security)
    warn("Policy turns row security off (enforceEntitlements: false)");

  let ds;
  try {
    ds = await createDataSource(config);
    await ds.ping();
    pass(`Database reachable: ${ds.description}`);
  } catch (err) {
    bad(`Database: ${(err as Error).message}`);
  }

  try {
    const m = SemanticModel.load(config.semanticModelPath, config.dialect, todayIso(config));
    pass(
      `Vocabulary "${m.data.name}" is valid (${m.tables.length} tables, ${m.data.metrics.length} metrics)`,
    );
    if (ds) {
      const problems = await validateModelAgainstDatabase(m, ds);
      if (problems.length) bad(`Vocabulary vs database:\n    - ${problems.join("\n    - ")}`);
      else pass("Vocabulary matches the database");
    }
  } catch (err) {
    bad((err as Error).message);
  }
  await ds?.close();

  try {
    const provider = await createModelProvider(config);
    const reply = await provider.run({
      system: "Reply with the single word OK.",
      history: [],
      question: "Health check. Reply OK.",
      tools: [],
      callTool: async () => "{}",
      shouldStop: () => false,
      maxSteps: 1,
      timeoutMs: 60_000,
    });
    await provider.close();
    if (reply.text) pass(`AI provider "${provider.name}" responded`);
    else warn(`AI provider "${provider.name}" responded without text`);
  } catch (err) {
    bad(`AI provider: ${(err as Error).message}`);
  }

  console.log(ok ? green("\nAll checks passed.") : red("\nSome checks failed."));
  return ok ? 0 : 1;
}

const isLoopback = (host: string) => ["127.0.0.1", "::1", "localhost"].includes(host);

/**
 * Caller identity for `serve`, from environment variables:
 *   ASKSAFE_JWT_SECRET / ASKSAFE_JWT_PUBLIC_KEY_FILE (+ ASKSAFE_JWT_ISSUER, ASKSAFE_JWT_AUDIENCE, ASKSAFE_JWT_CLAIM)
 *   ASKSAFE_PROXY_SECRET (+ ASKSAFE_USER_HEADER, default x-forwarded-user)
 *   otherwise the OS user (local use only).
 */
export function identityFromEnv(env: NodeJS.ProcessEnv): IdentityOption {
  if (env.ASKSAFE_JWT_SECRET || env.ASKSAFE_JWT_PUBLIC_KEY_FILE) {
    if (env.ASKSAFE_JWT_SECRET && env.ASKSAFE_JWT_SECRET.length < 32)
      throw new Error("ASKSAFE_JWT_SECRET must be at least 32 characters.");
    return {
      kind: "jwt",
      secret: env.ASKSAFE_JWT_SECRET || undefined,
      publicKey: env.ASKSAFE_JWT_PUBLIC_KEY_FILE
        ? readFileSync(env.ASKSAFE_JWT_PUBLIC_KEY_FILE, "utf8")
        : undefined,
      issuer: env.ASKSAFE_JWT_ISSUER || undefined,
      audience: env.ASKSAFE_JWT_AUDIENCE || undefined,
      claim: env.ASKSAFE_JWT_CLAIM || undefined,
    };
  }
  if (env.ASKSAFE_PROXY_SECRET) {
    if (env.ASKSAFE_PROXY_SECRET.length < 16)
      throw new Error("ASKSAFE_PROXY_SECRET must be at least 16 characters.");
    return {
      kind: "header",
      header: env.ASKSAFE_USER_HEADER || "x-forwarded-user",
      secret: env.ASKSAFE_PROXY_SECRET,
    };
  }
  return "os-user";
}

export function fail(message: string): number {
  console.error(red(message));
  return 1;
}
