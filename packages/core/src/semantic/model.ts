import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import type { ColumnFormat } from "../contracts.js";
import type { Dialect } from "../config.js";
import type { DataSource } from "../datasource/types.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const Format = z.enum(["text", "integer", "decimal", "currency", "percent", "date", "month"]);

/** A SQL expression, either shared by all dialects or written per dialect (sqlite / postgres / oracle / …). */
const Expression = z.union([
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
]);

const ColumnDef = z.object({
  name: z.string(),
  label: z.string(),
  description: z.string().default(""),
  synonyms: z.array(z.string()).default([]),
  format: Format.optional(),
  sensitive: z.boolean().default(false),
  categorical: z.boolean().default(false),
});

const EntityDef = z.object({
  table: z.string(),
  label: z.string(),
  description: z.string().default(""),
  synonyms: z.array(z.string()).default([]),
  columns: z.array(ColumnDef).min(1),
});

const ColumnRef = z.string().regex(/^[A-Za-z_][\w$#]*\.[A-Za-z_][\w$#]*$/, "Use TABLE.COLUMN");

const RelationshipDef = z.object({ from: ColumnRef, to: ColumnRef });

const MetricDef = z.object({
  name: z.string(),
  label: z.string(),
  synonyms: z.array(z.string()).default([]),
  description: z.string().default(""),
  expression: Expression,
  tables: z.array(z.string()).min(1),
  required_filters: z.array(Expression).default([]),
  date_column: ColumnRef.optional(),
  format: Format.optional(),
});

const FilterDef = z.object({
  name: z.string(),
  label: z.string(),
  synonyms: z.array(z.string()).default([]),
  description: z.string().default(""),
  expression: Expression,
  tables: z.array(z.string()).min(1),
});

export const SemanticModelSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  time: z
    .object({
      default_date_column: ColumnRef.optional(),
      date_storage: z.string().optional(),
      fiscal_year_start_month: z.number().int().min(1).max(12).default(1),
      periods: z.array(z.object({ term: z.string(), meaning: z.string() })).default([]),
    })
    .default({ fiscal_year_start_month: 1, periods: [] }),
  entities: z.array(EntityDef).min(1),
  relationships: z.array(RelationshipDef).default([]),
  metrics: z.array(MetricDef).default([]),
  filters: z.array(FilterDef).default([]),
});

export type SemanticModelData = z.infer<typeof SemanticModelSchema>;
export type EntityDef = z.infer<typeof EntityDef>;
export type ColumnDef = z.infer<typeof ColumnDef>;
export type MetricDef = z.infer<typeof MetricDef>;
export type FilterDef = z.infer<typeof FilterDef>;

// ---------------------------------------------------------------------------
// Search results
// ---------------------------------------------------------------------------

export type SearchHit =
  | {
      kind: "metric";
      name: string;
      label: string;
      score: number;
      description: string;
      expression: string;
      tables: string[];
      requiredFilters: string[];
      dateColumn?: string;
      format?: ColumnFormat;
    }
  | {
      kind: "filter";
      name: string;
      label: string;
      score: number;
      description: string;
      expression: string;
      tables: string[];
    }
  | { kind: "table"; name: string; label: string; score: number; description: string }
  | {
      kind: "column";
      name: string;
      label: string;
      score: number;
      description: string;
      table: string;
      format?: ColumnFormat;
    };

const STOP = new Set(
  "a an the of for to in on by and or with what which who how many much show me list give get all our my is are was were did do does per each this that last next top from between than over under please".split(
    " ",
  ),
);

function stem(w: string): string {
  return w
    .toLowerCase()
    .replace(/(ies)$/, "y")
    .replace(/(ing|ed|es|s)$/, "")
    .replace(/[^a-z0-9%]/g, "");
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9%]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem)
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export class SemanticModel {
  private readonly tableIndex = new Map<string, EntityDef>();

  constructor(
    readonly data: SemanticModelData,
    readonly dialect: Dialect,
    readonly today: string,
  ) {
    for (const e of data.entities) this.tableIndex.set(e.table.toUpperCase(), e);
  }

  static load(file: string, dialect: Dialect, today: string): SemanticModel {
    const raw = parse(readFileSync(file, "utf8")) as unknown;
    const result = SemanticModelSchema.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
      throw new Error(`Invalid semantic model ${file}:\n${issues}`);
    }
    const model = new SemanticModel(result.data, dialect, today);
    model.checkInternalConsistency();
    return model;
  }

  /** Resolve a dialect-specific expression and substitute template variables. */
  resolve(expr: z.infer<typeof Expression>): string {
    const text = typeof expr === "string" ? expr : expr[this.dialect];
    if (text === undefined)
      throw new Error(
        `The vocabulary has no ${this.dialect} version of an expression: ${JSON.stringify(expr)}`,
      );
    return text
      .replace(/\{\{today\}\}/g, this.today)
      .replace(/\s+/g, " ")
      .trim();
  }

  get tables(): string[] {
    return [...this.tableIndex.keys()];
  }

  /** Upper-case table name -> the name exactly as written in the vocabulary. */
  tableNames(): Map<string, string> {
    return new Map([...this.tableIndex].map(([k, e]) => [k, e.table]));
  }

  entity(table: string): EntityDef | undefined {
    return this.tableIndex.get(table.toUpperCase());
  }

  isAllowedTable(table: string): boolean {
    return this.tableIndex.has(table.toUpperCase());
  }

  /** Map of TABLE -> sensitive column names (upper case). */
  sensitiveColumns(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const e of this.data.entities) {
      const cols = e.columns.filter((c) => c.sensitive).map((c) => c.name.toUpperCase());
      if (cols.length) out.set(e.table.toUpperCase(), new Set(cols));
    }
    return out;
  }

  columnFormat(table: string, column: string): ColumnFormat | undefined {
    return this.entity(table)?.columns.find((c) => c.name.toUpperCase() === column.toUpperCase())?.format;
  }

  /** Label/format lookup by bare column name across all tables (first match wins). */
  findColumnByName(column: string): ColumnDef | undefined {
    for (const e of this.data.entities) {
      const c = e.columns.find((x) => x.name.toUpperCase() === column.toUpperCase());
      if (c) return c;
    }
    return undefined;
  }

  relationshipsFor(tables?: string[]): { from: string; to: string }[] {
    if (!tables || tables.length === 0) return this.data.relationships;
    const set = new Set(tables.map((t) => t.toUpperCase()));
    return this.data.relationships.filter(
      (r) => set.has(r.from.split(".")[0]!.toUpperCase()) || set.has(r.to.split(".")[0]!.toUpperCase()),
    );
  }

  metric(name: string): MetricDef | undefined {
    return this.data.metrics.find((m) => m.name === name);
  }

  /** Keyword search across metrics, filters, tables and columns using labels, synonyms and descriptions. */
  search(query: string, limit = 12): SearchHit[] {
    const q = tokens(query);
    if (q.length === 0) return [];
    const qJoined = ` ${q.join(" ")} `;

    const score = (label: string, synonyms: string[], description: string, name: string): number => {
      // Best matching phrase counts fully; further matching phrases add a little (so a long synonym list
      // sharing one common word does not outrank a precise phrase match).
      const phraseScores: number[] = [];
      for (const phrase of [label, name.replace(/_/g, " "), ...synonyms]) {
        const pt = tokens(phrase);
        if (pt.length === 0) continue;
        if (qJoined.includes(` ${pt.join(" ")} `))
          phraseScores.push(6 + pt.length * 2); // whole phrase match
        else phraseScores.push(pt.filter((t) => q.includes(t)).length * 2);
      }
      phraseScores.sort((a, b) => b - a);
      let s = (phraseScores[0] ?? 0) + phraseScores.slice(1).reduce((a, b) => a + b * 0.25, 0);
      const dt = new Set(tokens(description));
      s += q.filter((t) => dt.has(t)).length * 0.5;
      return s;
    };

    const hits: SearchHit[] = [];
    for (const m of this.data.metrics) {
      const s = score(m.label, m.synonyms, m.description, m.name);
      if (s > 0)
        hits.push({
          kind: "metric",
          name: m.name,
          label: m.label,
          score: s + 1,
          description: m.description,
          expression: this.resolve(m.expression),
          tables: m.tables,
          requiredFilters: m.required_filters.map((f) => this.resolve(f)),
          dateColumn: m.date_column,
          format: m.format,
        });
    }
    for (const f of this.data.filters) {
      const s = score(f.label, f.synonyms, f.description, f.name);
      if (s > 0)
        hits.push({
          kind: "filter",
          name: f.name,
          label: f.label,
          score: s + 1,
          description: f.description,
          expression: this.resolve(f.expression),
          tables: f.tables,
        });
    }
    for (const e of this.data.entities) {
      const s = score(e.label, e.synonyms, e.description, e.table);
      if (s > 0)
        hits.push({ kind: "table", name: e.table, label: e.label, score: s, description: e.description });
      for (const c of e.columns) {
        if (c.sensitive) continue;
        const cs = score(c.label, c.synonyms, c.description, c.name);
        if (cs >= 2)
          hits.push({
            kind: "column",
            name: c.name,
            table: e.table,
            label: c.label,
            score: cs - 0.5,
            description: c.description,
            format: c.format,
          });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Compact overview for the system prompt: tables and the approved metric/filter names. */
  summary(): string {
    const lines: string[] = [
      `Data domain: ${this.data.name} — ${this.data.description.trim()}`,
      "",
      "Tables:",
    ];
    for (const e of this.data.entities) lines.push(`- ${e.table} (${e.label}): ${e.description.trim()}`);
    lines.push("", "Approved metrics (use search_business_terms to get the exact formula):");
    for (const m of this.data.metrics)
      lines.push(
        `- ${m.name}: ${m.label}${m.synonyms.length ? ` (aka ${m.synonyms.slice(0, 4).join(", ")})` : ""}`,
      );
    lines.push("", "Approved business filters:");
    for (const f of this.data.filters) lines.push(`- ${f.name}: ${f.label}`);
    if (this.data.time.periods.length) {
      lines.push("", "Time period meanings:");
      for (const p of this.data.time.periods) lines.push(`- "${p.term}": ${p.meaning}`);
    }
    if (this.data.time.default_date_column)
      lines.push(`Default date column: ${this.data.time.default_date_column}`);
    if (this.data.time.date_storage) lines.push(`Date storage: ${this.data.time.date_storage}`);
    return lines.join("\n");
  }

  private checkInternalConsistency(): void {
    const problems: string[] = [];
    const checkRef = (ref: string, where: string) => {
      const [t, c] = ref.split(".");
      const e = t ? this.entity(t) : undefined;
      if (!e) problems.push(`${where}: unknown table in ${ref}`);
      else if (!e.columns.some((x) => x.name.toUpperCase() === c?.toUpperCase()))
        problems.push(`${where}: unknown column ${ref}`);
    };
    for (const r of this.data.relationships) {
      checkRef(r.from, "relationship");
      checkRef(r.to, "relationship");
    }
    for (const m of this.data.metrics) {
      for (const t of m.tables) if (!this.entity(t)) problems.push(`metric ${m.name}: unknown table ${t}`);
      if (m.date_column) checkRef(m.date_column, `metric ${m.name}`);
    }
    for (const f of this.data.filters)
      for (const t of f.tables) if (!this.entity(t)) problems.push(`filter ${f.name}: unknown table ${t}`);
    const names = [...this.data.metrics.map((m) => m.name), ...this.data.filters.map((f) => f.name)];
    const dup = names.filter((n, i) => names.indexOf(n) !== i);
    if (dup.length) problems.push(`duplicate metric/filter names: ${[...new Set(dup)].join(", ")}`);
    if (problems.length) throw new Error(`Semantic model is inconsistent:\n  - ${problems.join("\n  - ")}`);
  }
}

/** Check every table and column in the model exists in the connected database. */
export async function validateModelAgainstDatabase(model: SemanticModel, ds: DataSource): Promise<string[]> {
  const problems: string[] = [];
  for (const e of model.data.entities) {
    const info = await ds.describeTable(e.table);
    if (!info) {
      problems.push(`Table ${e.table} not found in ${ds.description}`);
      continue;
    }
    const dbCols = new Set(info.columns.map((c) => c.name.toUpperCase()));
    for (const c of e.columns)
      if (!dbCols.has(c.name.toUpperCase())) problems.push(`Column ${e.table}.${c.name} not found`);
  }
  return problems;
}
