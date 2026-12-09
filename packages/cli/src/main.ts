/**
 * asksafe — ask your database questions in plain English, safely.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type * as RedisAdapter from "@asksafe/db-redis";
import {
  bold,
  dim,
  findProjectFile,
  loadConfig,
  loadProject,
  red,
  yellow,
  type DatabaseConfig,
  type Dialect,
} from "@asksafe/core";
import { PROJECT_HELP, runProjectCommand } from "./commands.js";
import { runDemo } from "./demo.js";
import { printInitResult, runInit } from "./init.js";
import { ensurePlugins } from "./plugins.js";
import { VERSION } from "./version.js";

const HELP = `${bold("AskSafe")} ${VERSION} — ask your database questions in plain English, safely.

Usage: asksafe <command> [options]

Getting started:
  demo [folder]         Create a demo project with a generated sales database (default folder: asksafe-demo)
  init [folder]         Create a project for your database: drafts a pack from its catalogue
                          --db sqlite --path <file>                SQLite file
                          --db postgres [--url-env DATABASE_URL]   PostgreSQL (URL read from that variable)
                                        [--schema <name>]
                          --db oracle                              Oracle (DB_USER, DB_PASSWORD, DB_CONNECT_STRING)
                          --db mysql [--url-env DATABASE_URL]      MySQL / MariaDB (mysql://user:pw@host:3306/db)
                          --db sqlserver [--url-env DATABASE_URL]  SQL Server / Azure SQL
                                        [--schema dbo]             (sqlserver://user:pw@host:1433/db)
                          --db snowflake [--url-env DATABASE_URL]  Snowflake (snowflake://USER:PW@ACCOUNT/DB/SCHEMA?warehouse=WH)
                          --db bigquery [--url-env DATABASE_URL]   BigQuery (bigquery://PROJECT/DATASET)
                          --db redis [--url-env DATABASE_URL]      Redis (redis://user:pw@host:6379/0): drafts
                                        [--path redis-tables.yaml] redis-tables.yaml from the keys, or uses yours
                          --id <pack-id> --name "<Assistant name>" --tables A,B,C
                          --ai openai|anthropic|copilot [--model <name>]   --force

${PROJECT_HELP}

Options:
  -p, --project <file>  Project file (default: asksafe.yaml in this folder or a parent)
  --user <name>         Act as another user (only when the policy allows identity override)
  -h, --help            Show this help
  -v, --version         Show the version

Docs: https://github.com/Brijeshkupandey/opensrc#readme`;

async function main(argv: string[]): Promise<number> {
  // `pnpm asksafe …` from the repository runs in packages/cli; work in the folder the user called it from.
  if (process.env.npm_lifecycle_event === "cli" && process.env.INIT_CWD) process.chdir(process.env.INIT_CWD);
  const args = argv.filter((a) => a !== "--");
  // Global options may appear anywhere; pull them out first.
  let projectFlag: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-p" || a === "--project") projectFlag = args[++i];
    else if (a.startsWith("--project=")) projectFlag = a.slice("--project=".length);
    else rest.push(a);
  }
  const command = rest[0];
  if (!command || command === "help" || command === "-h" || command === "--help") {
    console.log(HELP);
    return 0;
  }
  if (command === "-v" || command === "--version" || command === "version") {
    console.log(VERSION);
    return 0;
  }

  if (command === "demo") {
    const { positionals, values } = parseArgs({
      args: rest.slice(1),
      allowPositionals: true,
      options: { today: { type: "string" }, force: { type: "boolean", default: false } },
    });
    return runDemo(positionals[0] ?? "asksafe-demo", values);
  }

  if (command === "init") {
    const { positionals, values } = parseArgs({
      args: rest.slice(1),
      allowPositionals: true,
      options: {
        db: { type: "string", default: "sqlite" },
        path: { type: "string" },
        "url-env": { type: "string", default: "DATABASE_URL" },
        schema: { type: "string" },
        dialect: { type: "string" },
        id: { type: "string", default: "data" },
        name: { type: "string", default: "Data Assistant" },
        tables: { type: "string" },
        ai: { type: "string", default: "openai" },
        model: { type: "string" },
        force: { type: "boolean", default: false },
      },
    });
    const dir = path.resolve(positionals[0] ?? ".");
    const kind = values.db!;
    let database: DatabaseConfig;
    let databaseYaml: Record<string, unknown>;
    if (kind === "sqlite") {
      if (!values.path) throw new Error("--path <file> is required for SQLite.");
      const abs = path.resolve(values.path);
      database = { kind, path: abs };
      databaseYaml = { kind, path: path.relative(dir, abs) || abs };
    } else if (kind === "postgres") {
      const envName = values["url-env"]!;
      const url = process.env[envName];
      if (!url)
        throw new Error(
          `Set ${envName} to the PostgreSQL URL (postgres://user:password@host:5432/db) first.`,
        );
      database = { kind, url, schema: values.schema };
      databaseYaml = { kind, url: `\${${envName}}`, ...(values.schema ? { schema: values.schema } : {}) };
    } else if (kind === "oracle") {
      const { DB_USER, DB_PASSWORD, DB_CONNECT_STRING } = process.env;
      if (!DB_USER || !DB_PASSWORD || !DB_CONNECT_STRING)
        throw new Error("Set DB_USER, DB_PASSWORD and DB_CONNECT_STRING first.");
      database = {
        kind,
        user: DB_USER,
        password: DB_PASSWORD,
        connectString: DB_CONNECT_STRING,
        schema: values.schema,
      };
      databaseYaml = {
        kind,
        user: "${DB_USER}",
        password: "${DB_PASSWORD}",
        connectString: "${DB_CONNECT_STRING}",
        ...(values.schema ? { schema: values.schema } : {}),
      };
    } else if (kind === "redis") {
      const envName = values["url-env"]!;
      const url = process.env[envName];
      if (!url) throw new Error(`Set ${envName} to the Redis URL (redis://user:password@host:6379/0) first.`);
      let mappingFile: string;
      if (values.path) mappingFile = path.resolve(values.path);
      else {
        // Redis has no catalogue: draft the key-to-table mapping from the keys themselves.
        const redis = (await import("@asksafe/db-redis")) as typeof RedisAdapter;
        mappingFile = path.join(dir, "redis-tables.yaml");
        if (existsSync(mappingFile) && !values.force)
          throw new Error(`${mappingFile} already exists (use --force to overwrite, or --path to use it).`);
        const reader = await redis.RedisReader.connect(url);
        let draft;
        try {
          draft = await redis.draftMapping(reader);
        } finally {
          await reader.close();
        }
        mkdirSync(dir, { recursive: true });
        writeFileSync(mappingFile, redis.mappingYaml(draft.mapping));
        const n = Object.keys(draft.mapping.tables).length;
        console.log(
          `${bold("Redis")}: mapped ${n} key prefix${n === 1 ? "" : "es"} to tables in redis-tables.yaml`,
        );
        for (const note of draft.notes) console.log(yellow(`! ${note}`));
      }
      database = { kind, url, path: mappingFile };
      databaseYaml = { kind, url: `\${${envName}}`, path: path.relative(dir, mappingFile) || mappingFile };
    } else {
      // MySQL, SQL Server and plug-in databases: a connection URL read from an environment variable.
      const envName = values["url-env"]!;
      const url = process.env[envName];
      const examples: Record<string, string> = {
        mysql: "MySQL URL (mysql://user:password@host:3306/db)",
        sqlserver: "SQL Server URL (sqlserver://user:password@host:1433/db)",
        snowflake: "Snowflake URL (snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA?warehouse=WH)",
        bigquery: "BigQuery URL (bigquery://PROJECT/DATASET)",
      };
      if (!url && examples[kind]) throw new Error(`Set ${envName} to the ${examples[kind]} first.`);
      database = { kind, url, schema: values.schema };
      databaseYaml = { kind, url: `\${${envName}}`, ...(values.schema ? { schema: values.schema } : {}) };
    }
    await ensurePlugins({ database, llm: { provider: values.ai! } });
    const r = await runInit({
      dir,
      id: values.id!,
      name: values.name!,
      database,
      databaseYaml,
      dialect: values.dialect as Dialect | undefined,
      tables: values.tables
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      ai: { provider: values.ai!, model: values.model },
      force: values.force,
    });
    printInitResult(dir, r);
    return 0;
  }

  const file = findProjectFile(process.cwd(), projectFlag);
  if (!file) {
    console.error(red("No asksafe.yaml found here or in a parent folder."));
    console.error(dim("Create one with `asksafe demo` or `asksafe init`, or pass --project <file>."));
    return 1;
  }
  const project = await loadProject(file, { importPlugin: (spec) => import(spec) });
  await ensurePlugins(loadConfig(project.config, { pack: project.pack }));
  return runProjectCommand(project, rest);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(red((err as Error)?.message ?? String(err)));
    process.exit(1);
  },
);
