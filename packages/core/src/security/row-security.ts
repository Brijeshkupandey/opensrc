/**
 * Row-level security and column masking, enforced in code for every query the AI model writes.
 *
 * How it works: the model writes SQL against the logical table names (e.g. CUSTOMERS). Before execution the
 * engine prepends one common table expression per restricted table with the SAME name:
 *
 *   WITH CUSTOMERS AS (
 *     SELECT CUSTOMER_ID, REGION_ID, … , '****' || substr(PHONE, -4) AS PHONE
 *     FROM main.CUSTOMERS WHERE REGION_ID IN ('R01','R03'))
 *   <the model's query>
 *
 * A CTE name takes precedence over a table name, so every reference in the model's query (including sub-queries
 * and its own CTEs) reads the filtered, masked rows. The guardrails reject schema-qualified names, so the model
 * cannot reach the physical table directly. In production the same rules should ALSO exist in the database
 * (secure views, Postgres row-level security policies, Oracle VPD) — this layer is defence in depth, not a replacement.
 */
import type { Dialect } from "../config.js";
import type { MaskKind, PackSecurity } from "../pack.js";
import type { SemanticModel } from "../semantic/model.js";

export interface Entitlements {
  userId: string;
  /** True when the user may see every key. */
  all: boolean;
  keys: string[];
}

export class EntitlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntitlementError";
  }
}

const KEY_RE = /^[A-Za-z0-9_\-.:/ ]{1,64}$/;

export function quoteKeys(keys: string[]): string {
  for (const k of keys) if (!KEY_RE.test(k)) throw new EntitlementError(`Invalid entitlement key "${k}".`);
  return keys.map((k) => `'${k.replace(/'/g, "''")}'`).join(", ");
}

function maskExpr(col: string, kind: MaskKind, dialect: Dialect): string {
  if (kind === "redact") return `CASE WHEN ${col} IS NULL THEN NULL ELSE '****' END`;
  const masked: Record<Dialect, string> = {
    sqlite: `'****' || substr(CAST(${col} AS TEXT), -4)`,
    postgres: `'****' || RIGHT(CAST(${col} AS TEXT), 4)`,
    oracle: `'****' || SUBSTR(CAST(${col} AS VARCHAR2(4000)), -4)`,
    mysql: `CONCAT('****', RIGHT(CAST(${col} AS CHAR), 4))`,
    sqlserver: `'****' + RIGHT(CAST(${col} AS NVARCHAR(4000)), 4)`,
    snowflake: `'****' || RIGHT(CAST(${col} AS VARCHAR), 4)`,
    bigquery: `CONCAT('****', RIGHT(CAST(${col} AS STRING), 4))`,
  };
  return `CASE WHEN ${col} IS NULL THEN NULL ELSE ${masked[dialect]} END`;
}

export class RowSecurity {
  private readonly tables: Map<string, PackSecurity["tables"][string]>;

  constructor(
    readonly config: PackSecurity,
    private readonly model: SemanticModel,
    private readonly dialect: Dialect,
    /** Schema / database that holds the physical tables: "main" (SQLite), the schema, the Oracle owner or the MySQL database. */
    private readonly baseQualifier: string,
  ) {
    this.tables = new Map(Object.entries(config.tables).map(([k, v]) => [k.toUpperCase(), v]));
    for (const t of this.tables.keys())
      if (!model.entity(t)) throw new Error(`Security rule for unknown table ${t}`);
  }

  isSecured(table: string): boolean {
    return this.tables.has(table.toUpperCase());
  }

  /** Columns that are masked, as TABLE -> Set(COLUMN). */
  maskedColumns(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const [t, rule] of this.tables) {
      const cols = Object.keys(rule.mask).map((c) => c.toUpperCase());
      if (cols.length) out.set(t, new Set(cols));
    }
    return out;
  }

  /** The table name exactly as the vocabulary spells it (matters where names are case-sensitive, e.g. MySQL). */
  private exact(table: string): string {
    return this.model.entity(table)?.table ?? table.toUpperCase();
  }

  private base(table: string): string {
    return `${this.baseQualifier}.${this.exact(table)}`;
  }

  /** The secured CTE body for one table. */
  cteFor(table: string, ent: Entitlements): string {
    const t = table.toUpperCase();
    const rule = this.tables.get(t)!;
    const entity = this.model.entity(t)!;
    const cteName = this.exact(t);
    const masks = new Map(Object.entries(rule.mask).map(([c, k]) => [c.toUpperCase(), k]));
    const cols = entity.columns
      .filter((c) => !c.sensitive)
      .map((c) => {
        const name = c.name.toUpperCase();
        const m = masks.get(name);
        return m ? `${maskExpr(name, m, this.dialect)} AS ${name}` : name;
      });
    let where = "";
    if (rule.filter) {
      if (ent.all) where = "";
      else {
        if (ent.keys.length === 0)
          throw new EntitlementError(
            `You are not entitled to any ${this.config.keyLabel}. Ask your administrator for access.`,
          );
        const filter = rule.filter
          .replace(/\{\{keys\}\}/g, quoteKeys(ent.keys))
          .replace(/\{\{base:([A-Za-z_][\w$#]*)\}\}/g, (_, name: string) => this.base(name));
        where = ` WHERE ${filter}`;
      }
    }
    return `${cteName} AS (SELECT ${cols.join(", ")} FROM ${this.base(t)}${where})`;
  }

  /**
   * Wrap a guard-approved query so every restricted table it references reads the secured rows.
   * `tables` is GuardResult.tables (upper case, CTE names excluded).
   */
  apply(sql: string, tables: string[], ent: Entitlements): string {
    const secured = [...new Set(tables.map((t) => t.toUpperCase()))].filter((t) => this.tables.has(t));
    if (secured.length === 0) return sql;
    const ctes = secured.map((t) => this.cteFor(t, ent)).join(",\n  ");
    const lead = /^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/.exec(sql)![0];
    const body = sql.slice(lead.length);
    const withMatch = /^WITH\s+(RECURSIVE\s+)?/i.exec(body);
    if (withMatch)
      return `WITH ${withMatch[1] ? "RECURSIVE " : ""}${ctes},\n${body.slice(withMatch[0].length)}`;
    if (/^SELECT\b/i.test(body)) return `WITH ${ctes}\n${body}`;
    // A parenthesised query: select from it as an inline view.
    return `WITH ${ctes}\nSELECT * FROM ${body} q`;
  }
}

/** A user name normalised for entitlement lookups and audit. */
export function normaliseUser(userId: string | undefined): string {
  return (userId ?? "").trim().toUpperCase();
}
