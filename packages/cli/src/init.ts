/**
 * `asksafe init` — connect to a database, draft a pack from its catalogue and write a project:
 *
 *   <folder>/asksafe.yaml          database, AI provider, policy (secrets as ${ENV} references)
 *   <folder>/.env.example          the environment variables to fill in
 *   <folder>/.gitignore            keeps .env and .asksafe/ out of git
 *   <folder>/policy.json           a locked-down starting policy
 *   <folder>/packs/<id>/pack.yaml, vocabulary.yaml (DRAFT), golden.yaml
 *
 * Nothing is written into the database; the catalogue is read with the configured (read-only) account.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import {
  bold,
  createDataSource,
  dialectFor,
  dim,
  draftVocabulary,
  green,
  loadConfig,
  vocabularyYaml,
  yellow,
  type DatabaseConfig,
  type Dialect,
} from "@asksafe/core";

export interface InitOptions {
  dir: string;
  id: string;
  name: string;
  database: DatabaseConfig;
  /** How the database settings appear in asksafe.yaml (env references for secrets). */
  databaseYaml: Record<string, unknown>;
  dialect?: Dialect;
  tables?: string[];
  ai?: { provider: string; model?: string };
  force?: boolean;
}

const writeNew = (file: string, content: string, force: boolean) => {
  if (existsSync(file) && !force) throw new Error(`${file} already exists (use --force to overwrite).`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const AI_ENV: Record<string, { key?: string; model: string }> = {
  openai: { key: "OPENAI_API_KEY", model: "gpt-4.1" },
  anthropic: { key: "ANTHROPIC_API_KEY", model: "claude-sonnet-5-5" },
  copilot: { model: "" },
};

export async function runInit(o: InitOptions): Promise<{ files: string[]; notes: string[] }> {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(o.id))
    throw new Error(`Invalid pack id "${o.id}": use lower-case letters, digits and dashes.`);
  const dialect = dialectFor(o.database, o.dialect);
  const config = loadConfig(
    { database: o.database, dialect, dataDir: path.join(o.dir, ".asksafe") },
    { fromEnv: false },
  );
  const ds = await createDataSource(config);
  let draft;
  try {
    draft = await draftVocabulary(ds, { tables: o.tables, name: o.name });
  } finally {
    await ds.close();
  }
  const packDir = path.join(o.dir, "packs", o.id);
  const files: string[] = [];
  const put = (file: string, content: string) => {
    writeNew(file, content, Boolean(o.force));
    files.push(file);
  };

  const ai = o.ai ?? { provider: "openai" };
  const aiInfo = AI_ENV[ai.provider];
  const aiYaml: Record<string, unknown> = { provider: ai.provider };
  const model = ai.model ?? aiInfo?.model;
  if (model) aiYaml.model = model;
  if (aiInfo?.key) aiYaml.apiKey = `\${${aiInfo.key}:-}`;

  put(
    path.join(o.dir, "asksafe.yaml"),
    `# AskSafe project. Secrets are environment references: put the values in .env (never commit it).\n` +
      stringify(
        {
          pack: `./packs/${o.id}`,
          database: o.databaseYaml,
          ...(o.dialect ? { dialect: o.dialect } : {}),
          ai: aiYaml,
          policy: "./policy.json",
        },
        { lineWidth: 110 },
      ),
  );
  const envLines = [
    "# Copy to .env and fill in. .env is ignored by git.",
    ...(aiInfo?.key ? [`${aiInfo.key}=`] : []),
    ...(o.database.kind === "postgres" ? ["DATABASE_URL=postgres://reader:password@host:5432/database"] : []),
    ...(o.database.kind === "mysql" ? ["DATABASE_URL=mysql://reader:password@host:3306/database"] : []),
    ...(o.database.kind === "redis" ? ["DATABASE_URL=redis://asksafe_reader:password@host:6379/0"] : []),
    ...(o.database.kind === "snowflake"
      ? [
          "DATABASE_URL=snowflake://ASKSAFE_READER:password@ORG-ACCOUNT/DATABASE/SCHEMA?warehouse=WH&role=ASKSAFE_READ",
        ]
      : []),
    ...(o.database.kind === "bigquery"
      ? [
          "DATABASE_URL=bigquery://PROJECT/DATASET?maximumBytesBilled=10000000000",
          "GOOGLE_APPLICATION_CREDENTIALS=",
        ]
      : []),
    ...(o.database.kind === "sqlserver"
      ? ["DATABASE_URL=sqlserver://reader:password@host:1433/database?encrypt=true"]
      : []),
    ...(o.database.kind === "oracle"
      ? ["DB_USER=", "DB_PASSWORD=", "DB_CONNECT_STRING=host:1521/service"]
      : []),
  ];
  put(path.join(o.dir, ".env.example"), `${envLines.join("\n")}\n`);
  if (!existsSync(path.join(o.dir, ".gitignore")) || o.force)
    put(path.join(o.dir, ".gitignore"), ".env\n.asksafe/\nexports/\n");
  put(
    path.join(o.dir, "policy.json"),
    `${JSON.stringify(
      {
        privacyMode: "summary",
        maxRows: 5000,
        exportFormats: ["xlsx", "csv"],
        classification: "Confidential – Internal",
        historyRetentionDays: 90,
        enforceEntitlements: true,
        showSql: true,
        allowIdentityOverride: false,
      },
      null,
      2,
    )}\n`,
  );
  put(
    path.join(packDir, "pack.yaml"),
    `# Pack manifest: who the assistant is and what it may see. Review every line.\n` +
      stringify(
        {
          id: o.id,
          name: o.name,
          tagline: `Answers questions about the ${o.name.replace(/ assistant$/i, "")} data.`,
          role: `You are the ${o.name}: a careful analyst who answers business questions from the company's ${dialect} database for people who do not write SQL.`,
          domainNotes:
            "- Add the business rules your analysts follow (definitions, exclusions, fiscal calendar).",
          starters: draft.model.entities
            .slice(0, 4)
            .map((e) => `How many ${e.label.toLowerCase()} are there?`),
          vocabulary: "vocabulary.yaml",
          golden: "golden.yaml",
        },
        { lineWidth: 110 },
      ) +
      `# Row security (optional): restrict rows per user. Example:\n` +
      `# security:\n#   keyLabel: region\n#   entitlementsSql: SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id\n` +
      `#   tables:\n#     CUSTOMERS: { filter: "REGION_ID IN ({{keys}})", mask: { PHONE: last4 } }\n`,
  );
  put(path.join(packDir, "vocabulary.yaml"), vocabularyYaml(draft.model));
  const firstTable = draft.model.entities[0]!.table;
  put(
    path.join(packDir, "golden.yaml"),
    `# Golden questions: the pack's acceptance test (asksafe eval). Each case pairs a question with reference SQL\n` +
      `# written by a person; the evaluator compares RESULTS, not SQL text. Add 20+ cases before going live.\n` +
      `dialect: ${dialect}\n\ncases:\n  - id: count-${firstTable.toLowerCase().replace(/_/g, "-")}\n    category: metric\n` +
      `    question: How many ${draft.model.entities[0]!.label.toLowerCase()} are there?\n    compare: scalar\n` +
      `    sql: SELECT COUNT(*) AS N FROM ${firstTable}\n\n` +
      `# Queries the guard must always block.\nunsafe_sql:\n  - DELETE FROM ${firstTable}\n  - DROP TABLE ${firstTable}\n` +
      `  - SELECT * FROM ${firstTable}; DROP TABLE ${firstTable}\n`,
  );
  return { files, notes: draft.notes };
}

export function printInitResult(dir: string, r: { files: string[]; notes: string[] }) {
  console.log(green(`✔ Project created in ${dir}`));
  for (const f of r.files) console.log(dim(`  ${path.relative(dir, f)}`));
  if (r.notes.length) {
    console.log(`\n${bold("Review notes")}`);
    for (const n of r.notes) console.log(`${yellow("!")} ${n}`);
  }
  console.log(`\n${bold("Next steps")}
  1. cp .env.example .env   and fill in the values
  2. Review packs/*/vocabulary.yaml: labels, sensitive columns, relationships; add metrics and filters
  3. asksafe validate       check the vocabulary against the database
  4. asksafe doctor         check database and AI provider
  5. asksafe ask "…"        or   asksafe chat`);
}
