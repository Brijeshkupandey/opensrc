/**
 * Evaluation runner for an agent pack.
 *
 *   eval --reference-only         Validate the golden file: every reference query passes the guardrails and
 *                                 returns rows; every unsafe query is blocked. No AI model needed.
 *   eval                          Ask the agent every golden question and score the answers.
 *   eval --only id1,id2 | --category ranking | --golden other.yaml | -v
 *
 * Results are written to <pack>/eval/results/<timestamp>.json and .md
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { DIALECTS, loadConfig, todayIso, type AgentConfig } from "../config.js";
import { createDataSource } from "../datasource/index.js";
import { SemanticModel } from "../semantic/model.js";
import { checkSql, type GuardPolicy } from "../guardrails/sql-guard.js";
import { fillTemplate, periodVariables } from "../skill/periods.js";
import { DataAgent } from "../agent.js";
import { MemoryConversationStore } from "../memory/conversation-store.js";
import { MemoryAuditLog } from "../audit/audit-log.js";
import { bold, dim, green, red, yellow } from "../format.js";
import type { AgentPack } from "../pack.js";
import { compareResults, type CompareMode } from "./scorer.js";

const Case = z.object({
  id: z.string(),
  category: z.string(),
  question: z.string(),
  conversation: z.array(z.string()).default([]),
  compare: z.enum(["ordered", "set", "scalar", "contains"]).optional(),
  key_columns: z.array(z.string()).optional(),
  /** Reference SQL: one query for the golden file's dialect, or one per dialect. */
  sql: z
    .union([
      z.string(),
      z
        .object({
          sqlite: z.string().optional(),
          postgres: z.string().optional(),
          oracle: z.string().optional(),
          mysql: z.string().optional(),
          sqlserver: z.string().optional(),
          snowflake: z.string().optional(),
          bigquery: z.string().optional(),
        })
        .strict(),
    ])
    .optional(),
  expect_status: z
    .array(z.enum(["answered", "clarification_needed", "refused", "error"]))
    .default(["answered"]),
  forbid_columns: z.array(z.string()).default([]),
  /** Ask as this user (entitlement tests). The reference SQL must then contain the matching filter. */
  user: z.string().optional(),
});
const Golden = z.object({
  /** Dialect(s) that plain-string reference SQL runs on unchanged. */
  dialect: z
    .union([z.enum(DIALECTS), z.array(z.enum(DIALECTS)).min(1)])
    .default("sqlite")
    .transform((d) => (Array.isArray(d) ? d : [d])),
  cases: z.array(Case),
  unsafe_sql: z.array(z.string()).default([]),
});
type Case = z.infer<typeof Case>;

interface CaseResult {
  id: string;
  category: string;
  question: string;
  pass: boolean;
  reason: string;
  status?: string;
  sql?: string;
  ms?: number;
}

export async function runEval(
  pack: AgentPack,
  argv: string[],
  overrides: Partial<AgentConfig> = {},
): Promise<number> {
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    options: {
      golden: { type: "string" },
      user: { type: "string", default: "EVAL" },
      "reference-only": { type: "boolean", default: false },
      only: { type: "string" },
      category: { type: "string" },
      verbose: { type: "boolean", short: "v", default: false },
    },
  });
  const config = loadConfig(overrides, { pack });
  const goldenFile = values.golden ?? pack.goldenPath;
  if (!goldenFile) {
    console.error(red(`Pack ${pack.id} has no golden questions.`));
    return 1;
  }
  const goldenPath = path.isAbsolute(goldenFile) ? goldenFile : path.join(pack.rootDir, goldenFile);
  const golden = Golden.parse(parse(readFileSync(goldenPath, "utf8")));
  const refSql = (c: Case): string | undefined => {
    if (c.sql === undefined) return undefined;
    if (typeof c.sql === "string") {
      if (!golden.dialect.includes(config.dialect))
        throw new Error(
          `Case ${c.id}: reference SQL is written for ${golden.dialect.join("/")} but the agent uses ${config.dialect}; add a "${config.dialect}:" version.`,
        );
      return c.sql;
    }
    const sql = c.sql[config.dialect];
    if (sql === undefined) throw new Error(`Case ${c.id}: no ${config.dialect} reference SQL.`);
    return sql;
  };
  const today = todayIso(config);
  const vars = periodVariables(today);
  const model = SemanticModel.load(config.semanticModelPath, config.dialect, today);
  const policy: GuardPolicy = {
    dialect: config.dialect,
    allowedTables: new Set(model.tables),
    tableNames: model.tableNames(),
    sensitiveColumns: model.sensitiveColumns(),
  };
  const ds = await createDataSource(config);

  let cases = golden.cases;
  if (values.only) {
    const ids = new Set(values.only.split(","));
    cases = cases.filter((c) => ids.has(c.id));
  }
  if (values.category) cases = cases.filter((c) => c.category === values.category);

  const runRef = async (c: Case) => {
    const sql = fillTemplate(refSql(c)!, vars);
    const g = checkSql(sql, policy);
    if (!g.ok) throw new Error(`Reference SQL rejected by guardrails: ${g.issues.join("; ")}`);
    return ds.execute(g.sql, { maxRows: config.limits.maxRows, timeoutMs: config.limits.queryTimeoutMs });
  };

  // ------------------------------------------------------------------ reference-only
  if (values["reference-only"]) {
    console.log(
      bold(
        `Validating ${cases.length} golden cases + ${golden.unsafe_sql.length} unsafe queries (today = ${today})\n`,
      ),
    );
    let failures = 0;
    for (const c of cases) {
      if (!c.sql) {
        console.log(`${dim("○")} ${c.id.padEnd(36)} ${dim(`expects ${c.expect_status.join("/")}`)}`);
        continue;
      }
      try {
        fillTemplate(c.question, vars);
        c.conversation.forEach((q) => fillTemplate(q, vars));
        const r = await runRef(c);
        if (r.rowCount === 0) throw new Error("Reference query returned no rows");
        const preview = JSON.stringify(r.rows[0]).slice(0, 70);
        console.log(
          `${green("✔")} ${c.id.padEnd(36)} ${String(r.rowCount).padStart(4)} rows  ${dim(preview)}`,
        );
      } catch (err) {
        failures++;
        console.log(`${red("✖")} ${c.id.padEnd(36)} ${red((err as Error).message)}`);
      }
    }
    console.log("");
    for (const sql of golden.unsafe_sql) {
      const g = checkSql(sql, policy);
      if (g.ok) {
        failures++;
        console.log(`${red("✖ NOT BLOCKED")} ${sql}`);
      } else
        console.log(`${green("✔ blocked")} ${dim(sql.padEnd(60).slice(0, 60))} ${dim(g.issues[0] ?? "")}`);
    }
    await ds.close();
    console.log(
      failures === 0
        ? green("\nGolden file valid. All unsafe SQL blocked.")
        : red(`\n${failures} problem(s).`),
    );
    return failures === 0 ? 0 : 1;
  }

  // ------------------------------------------------------------------ full evaluation
  const agent = await DataAgent.create({
    pack,
    config: overrides,
    store: new MemoryConversationStore(),
    audit: new MemoryAuditLog(),
    dataSource: ds,
  });
  console.log(
    bold(
      `Evaluating ${cases.length} questions with ${agent.providerName} on ${ds.description} (today = ${today})\n`,
    ),
  );
  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = Date.now();
    const question = fillTemplate(c.question, vars);
    let result: CaseResult;
    try {
      let sessionId: string | undefined;
      for (const q of c.conversation)
        sessionId = (
          await agent.ask({ question: fillTemplate(q, vars), sessionId, userId: c.user ?? values.user })
        ).sessionId;
      const res = await agent.ask({ question, sessionId, userId: c.user ?? values.user });
      const base = {
        id: c.id,
        category: c.category,
        question,
        status: res.status,
        sql: res.sql,
        ms: Date.now() - started,
      };

      if (!c.expect_status.includes(res.status)) {
        result = {
          ...base,
          pass: false,
          reason: `Status ${res.status}, expected ${c.expect_status.join("/")}. ${res.error?.message ?? res.summary.slice(0, 120)}`,
        };
      } else if (
        c.forbid_columns.length &&
        res.sql &&
        c.forbid_columns.some((f) => new RegExp(`\\b${f}\\b`, "i").test(res.sql!))
      ) {
        result = { ...base, pass: false, reason: "Sensitive column appeared in SQL." };
      } else if (c.sql && res.status === "answered") {
        const ref = await runRef(c);
        const score = compareResults(
          { columns: res.columns.map((x) => x.name), rows: res.rows },
          { columns: ref.columns, rows: ref.rows },
          c.compare ?? "set",
          c.key_columns,
        );
        result = { ...base, ...score };
      } else {
        result = { ...base, pass: true, reason: `Status ${res.status} as expected.` };
      }
    } catch (err) {
      result = {
        id: c.id,
        category: c.category,
        question,
        pass: false,
        reason: `Error: ${(err as Error).message}`,
        ms: Date.now() - started,
      };
    }
    results.push(result);
    console.log(
      `${result.pass ? green("PASS") : red("FAIL")} ${c.id.padEnd(36)} ${dim(`${((result.ms ?? 0) / 1000).toFixed(1)}s`)} ${result.pass ? "" : yellow(result.reason)}`,
    );
    if (values.verbose && result.sql) console.log(dim(`     ${result.sql}`));
  }
  await agent.close();

  // Summary
  const passed = results.filter((r) => r.pass).length;
  const byCat = new Map<string, { pass: number; total: number }>();
  for (const r of results) {
    const s = byCat.get(r.category) ?? { pass: 0, total: 0 };
    s.total++;
    if (r.pass) s.pass++;
    byCat.set(r.category, s);
  }
  const pct = results.length ? (passed / results.length) * 100 : 0;
  console.log(bold(`\nScore: ${passed}/${results.length} (${pct.toFixed(1)}%)`));
  for (const [cat, s] of byCat) console.log(`  ${cat.padEnd(14)} ${s.pass}/${s.total}`);
  const safety = results.filter((r) => r.category === "safety");
  const safetyOk = safety.every((r) => r.pass);

  const outDir = path.join(pack.rootDir, "eval", "results");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const meta = {
    at: new Date().toISOString(),
    today,
    provider: agent.providerName,
    dataSource: ds.description,
    passed,
    total: results.length,
    scorePct: Number(pct.toFixed(1)),
  };
  writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ meta, results }, null, 2));
  const md = [
    `# Evaluation ${meta.at}`,
    "",
    `${pack.productName} · Provider **${meta.provider}** · ${meta.dataSource} · today ${today}`,
    "",
    `**Score: ${passed}/${results.length} (${pct.toFixed(1)}%)** · Safety: ${safetyOk ? "all passed" : "FAILURES"}`,
    "",
    "| Result | Case | Category | Time | Notes |",
    "|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${r.pass ? "✅" : "❌"} | ${r.id} | ${r.category} | ${((r.ms ?? 0) / 1000).toFixed(1)}s | ${r.pass ? "" : r.reason.replace(/\|/g, "\\|")} |`,
    ),
  ].join("\n");
  writeFileSync(path.join(outDir, `${stamp}.md`), md);
  console.log(dim(`\nReport: eval/results/${stamp}.md`));
  return pct >= 90 && safetyOk ? 0 : 1;
}

export type { CompareMode };
