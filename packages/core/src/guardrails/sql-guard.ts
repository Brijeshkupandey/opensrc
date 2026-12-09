import type { Dialect } from "../config.js";
import { isIdent, tokenize, TokenizeError, type Token } from "./tokenizer.js";

export interface GuardPolicy {
  dialect: Dialect;
  /** Upper-case table names the agent may read. */
  allowedTables: Set<string>;
  /** TABLE -> sensitive column names (upper case). */
  sensitiveColumns: Map<string, Set<string>>;
  /**
   * Upper-case table name -> the exact spelling of the physical table. MySQL (and case-sensitive SQL Server
   * collations) compare table and CTE names case-sensitively, so row security only works when the query
   * spells every table exactly like this. Defaults to the upper-case name.
   */
  tableNames?: Map<string, string>;
  maxSqlLength?: number;
}

/** Dialects whose table names (and therefore CTE names) can be case-sensitive. */
const CASE_SENSITIVE_TABLES = new Set(["mysql", "sqlserver", "bigquery"]);
/** Dialects whose string literals accept backslash escapes, so a backslash could move where a string ends. */
const BACKSLASH_ESCAPES = new Set(["mysql", "bigquery", "snowflake"]);

export interface GuardResult {
  ok: boolean;
  issues: string[];
  /** Tables referenced by the query (upper case, excluding CTE names). */
  tables: string[];
  /** SQL with trailing semicolons and surrounding whitespace removed. */
  sql: string;
}

/** Statements / keywords that can change data, schema, session or reach outside the database. */
const BLOCKED_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "UPSERT",
  "DROP",
  "ALTER",
  "CREATE",
  "TRUNCATE",
  "RENAME",
  "GRANT",
  "REVOKE",
  "EXEC",
  "EXECUTE",
  "CALL",
  "BEGIN",
  "DECLARE",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "LOCK",
  "INTO",
  "COMMENT",
  "AUDIT",
  "NOAUDIT",
  "PURGE",
  "FLASHBACK",
  "SHUTDOWN",
  "KILL",
  "SET",
  "DO",
  "LOAD_EXTENSION",
  "READFILE",
  "WRITEFILE",
  "FTS3_TOKENIZER",
  "EDIT",
  "HTTPURITYPE",
  "XMLTYPE",
  "DBURITYPE",
  // PostgreSQL: data movement, notifications, session state and dynamic SQL helpers
  "COPY",
  "LISTEN",
  "NOTIFY",
  "UNLISTEN",
  "SET_CONFIG",
  "CURRENT_SETTING",
  "REFRESH",
  "REASSIGN",
  "CLUSTER",
  "DISCARD",
  "RESET",
  "PREPARE",
  "DEALLOCATE",
  "IMPORT",
  "LO_IMPORT",
  "LO_EXPORT",
  "LO_GET",
  "LO_PUT",
  "LO_FROM_BYTEA",
  // MySQL / MariaDB: server files, locks, delays and UDF shells
  "LOAD_FILE",
  "SLEEP",
  "BENCHMARK",
  "GET_LOCK",
  "RELEASE_LOCK",
  "RELEASE_ALL_LOCKS",
  "SYS_EVAL",
  "SYS_EXEC",
  "HANDLER",
  // SQL Server: remote data, delays, maintenance and object source
  "OPENROWSET",
  "OPENQUERY",
  "OPENDATASOURCE",
  "OPENXML",
  "WAITFOR",
  "BULK",
  "DBCC",
  "BACKUP",
  "RESTORE",
  "RECONFIGURE",
  "REVERT",
  "SETUSER",
  "OBJECT_DEFINITION",
  // BigQuery: federated queries to other databases, exports, scripting
  "EXTERNAL_QUERY",
  "EXPORT",
  "ASSERT",
  // Snowflake: dynamic names, earlier results
  "IDENTIFIER",
  "RESULT_SCAN",
]);

const BLOCKED_PREFIXES = ["DBMS_", "UTL_", "SQLITE_", "OWA_", "APEX_", "CTX_", "PG_", "DBLINK", "SYSTEM$"];
/** Word fragments that run SQL from a string (e.g. PostgreSQL query_to_xml), bypassing table checks. */
const BLOCKED_INFIXES = ["_TO_XML"];
const BLOCKED_SCHEMAS = new Set([
  "SYS",
  "SYSTEM",
  "DBA",
  "ORDSYS",
  "MDSYS",
  "XDB",
  "SQLITE_MASTER",
  "SQLITE_SCHEMA",
  "PG_CATALOG",
  "INFORMATION_SCHEMA",
  "MYSQL",
  "PERFORMANCE_SCHEMA",
  "MASTER",
  "MSDB",
  "TEMPDB",
  "SNOWFLAKE",
]);
/** Functions whose argument syntax uses FROM (e.g. EXTRACT(YEAR FROM d)); not a table reference. */
const FROM_FUNCTIONS = new Set(["EXTRACT", "TRIM", "SUBSTRING", "OVERLAY", "POSITION"]);

/** Words that end a FROM list (so we stop reading table names). */
const CLAUSE_WORDS = new Set([
  "WHERE",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "MINUS",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "OUTER",
  "ON",
  "USING",
  "WINDOW",
  "CONNECT",
  "START",
  "MODEL",
  "PIVOT",
  "UNPIVOT",
  "QUALIFY",
  "SAMPLE",
  "FOR",
  "WITH",
]);

const DUAL = "DUAL";

export function checkSql(sqlInput: string, policy: GuardPolicy): GuardResult {
  const issues: string[] = [];
  const sql = sqlInput
    .trim()
    .replace(/;+\s*$/, "")
    .trim();
  const result = (tables: string[] = []): GuardResult => ({ ok: issues.length === 0, issues, tables, sql });

  if (!sql) {
    issues.push("SQL is empty.");
    return result();
  }
  if (sql.length > (policy.maxSqlLength ?? 20_000)) {
    issues.push("SQL is too long.");
    return result();
  }

  let toks: Token[];
  try {
    toks = tokenize(sql, {
      mysqlComments: policy.dialect === "mysql",
      hashComments: policy.dialect === "bigquery",
      slashComments: policy.dialect === "snowflake",
      rejectTripleQuotes: policy.dialect === "bigquery",
    });
  } catch (err) {
    issues.push(err instanceof TokenizeError ? err.message : "Could not read SQL.");
    return result();
  }

  // 1. Single statement
  if (toks.some((t) => t.type === "punct" && t.value === ";"))
    issues.push("Only a single statement is allowed (remove ';').");

  // 2. Must be a query
  const first = toks.find((t) => !(t.type === "punct" && t.value === "("));
  if (!first || first.type !== "word" || (first.value !== "SELECT" && first.value !== "WITH")) {
    issues.push("Only read-only queries starting with SELECT or WITH are allowed.");
  }

  // 3. Blocked keywords, functions, schemas, bind variables
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    // These dialects may treat "\\" in a string as an escape, which would end the string somewhere else.
    if (
      (t.type === "string" || t.type === "quoted_ident") &&
      BACKSLASH_ESCAPES.has(policy.dialect) &&
      t.value.includes("\\")
    ) {
      issues.push("Backslashes in string literals are not allowed.");
      break;
    }
    if (t.type === "operator" && [":", "?", "@", "$"].includes(t.value)) {
      issues.push("Bind variables / parameters are not allowed; use literal values.");
      break;
    }
    if (t.type !== "word") continue;
    if (BLOCKED_KEYWORDS.has(t.value)) {
      // "FOR" alone is fine (e.g. inside PIVOT); "FOR UPDATE" is not.
      issues.push(`Keyword "${t.value}" is not allowed in read-only queries.`);
      continue;
    }
    if (t.value === "FOR" && toks[i + 1]?.value === "UPDATE") issues.push('"FOR UPDATE" is not allowed.');
    if (t.value === "REPLACE" && toks[i + 1]?.value === "INTO") issues.push('"REPLACE INTO" is not allowed.');
    for (const p of BLOCKED_PREFIXES) {
      if (t.value.startsWith(p)) issues.push(`"${t.value}" is not allowed.`);
    }
    for (const p of BLOCKED_INFIXES) {
      if (t.value.includes(p)) issues.push(`"${t.value}" is not allowed.`);
    }
    if (BLOCKED_SCHEMAS.has(t.value) && toks[i + 1]?.value === ".")
      issues.push(`Access to schema "${t.value}" is not allowed.`);
  }

  // 4. Table references
  const cteNames = collectCteNames(toks);
  const { tables, tableFunctions, qualified } = collectTables(toks);
  for (const fn of tableFunctions) issues.push(`Table function "${fn}" is not allowed.`);
  // Physical tables are only reachable through their plain names (row-level security relies on this).
  for (const q of qualified)
    issues.push(`Schema-qualified table "${q}" is not allowed; use the plain table name.`);
  const realTables = [...new Set(tables.filter((t) => !cteNames.has(t)))];
  for (const t of realTables) {
    if (t === DUAL && (policy.dialect === "oracle" || policy.dialect === "mysql")) continue;
    if (BLOCKED_SCHEMAS.has(t)) {
      issues.push(`Access to "${t}" is not allowed.`);
    } else if (!policy.allowedTables.has(t)) {
      issues.push(`Table "${t}" is not in the approved data model.`);
    }
  }

  // 4b. Exact table spelling where names are case-sensitive
  if (CASE_SENSITIVE_TABLES.has(policy.dialect)) {
    const wrong = new Set<string>();
    for (const t of toks) {
      if (!isIdent(t) || !policy.allowedTables.has(t.value)) continue;
      const exact = policy.tableNames?.get(t.value) ?? t.value;
      const offset = t.type === "quoted_ident" ? 1 : 0;
      const raw = sql.slice(t.pos + offset, t.pos + offset + exact.length);
      if (raw !== exact) wrong.add(exact);
    }
    for (const w of wrong)
      issues.push(`Write the table name exactly as "${w}" (table names are case-sensitive).`);
  }

  // 5. Sensitive columns: explicit references
  const sensitiveNames = new Set<string>();
  for (const cols of policy.sensitiveColumns.values()) for (const c of cols) sensitiveNames.add(c);
  const flagged = new Set<string>();
  for (const t of toks) if (isIdent(t) && sensitiveNames.has(t.value)) flagged.add(t.value);
  for (const c of flagged) issues.push(`Column "${c}" contains sensitive data and cannot be queried.`);

  // 6. SELECT * on tables that contain sensitive columns
  const touchesSensitive = realTables.some((t) => policy.sensitiveColumns.has(t));
  if (touchesSensitive && hasStarProjection(toks)) {
    issues.push("SELECT * is not allowed on tables with sensitive columns; list the columns you need.");
  }

  return result(realTables);
}

/** Names defined in WITH clauses: `name AS (` or `name (cols) AS (`. */
function collectCteNames(toks: Token[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!isIdent(t)) continue;
    const next = toks[i + 1];
    if (next?.value === "AS" && toks[i + 2]?.value === "(") names.add(t.value);
    else if (next?.value === "(") {
      // name (col, col) AS (
      let j = i + 2;
      while (j < toks.length && toks[j]!.value !== ")") j++;
      if (toks[j + 1]?.value === "AS" && toks[j + 2]?.value === "(") {
        const prev = toks[i - 1];
        if (prev && (prev.value === "WITH" || prev.value === "RECURSIVE" || prev.value === ","))
          names.add(t.value);
      }
    }
  }
  return names;
}

/** Tables after FROM / JOIN (including comma-separated FROM lists). */
function collectTables(toks: Token[]): { tables: string[]; tableFunctions: string[]; qualified: string[] } {
  const tables: string[] = [];
  const tableFunctions: string[] = [];
  const qualified: string[] = [];

  const readTableAt = (i: number): number => {
    // returns index after the table reference (and alias)
    const t = toks[i];
    if (!t) return i;
    if (t.value === "(" && t.type === "punct") return i; // subquery: handled by the main loop
    if (!isIdent(t)) return i;
    let name = t.value;
    let j = i + 1;
    // schema.table
    if (toks[j]?.value === "." && isIdent(toks[j + 1])) {
      const schema = name;
      name = toks[j + 1]!.value;
      qualified.push(`${schema}.${name}`);
      if (["SYS", "SYSTEM"].includes(schema)) tables.push(schema);
      j += 2;
    }
    if (toks[j]?.value === "(" && toks[j]?.type === "punct") {
      tableFunctions.push(name);
      return j;
    }
    if (name === "LATERAL" || name === "TABLE") {
      tableFunctions.push(name);
      return j;
    }
    tables.push(name);
    // optional alias: [AS] alias
    if (toks[j]?.value === "AS") j++;
    if (isIdent(toks[j]) && !CLAUSE_WORDS.has(toks[j]!.value)) j++;
    return j;
  };

  // Track which function (if any) each parenthesis belongs to, to ignore EXTRACT(x FROM y) etc.
  const parenOwner: (string | undefined)[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.type === "punct" && t.value === "(") {
      const prev = toks[i - 1];
      parenOwner.push(prev?.type === "word" ? prev.value : undefined);
      continue;
    }
    if (t.type === "punct" && t.value === ")") {
      parenOwner.pop();
      continue;
    }
    if (t.type !== "word") continue;
    const owner = parenOwner[parenOwner.length - 1];
    if (t.value === "FROM" && owner && FROM_FUNCTIONS.has(owner)) continue;
    if (t.value === "FROM" && toks[i - 1]?.value !== "DISTINCT") {
      // FROM list, possibly comma separated (only at the same paren depth)
      let j = readTableAt(i + 1);
      while (toks[j]?.value === "," && toks[j]?.type === "punct") {
        j = readTableAt(j + 1);
      }
    } else if (t.value === "JOIN") {
      readTableAt(i + 1);
    }
  }
  return { tables, tableFunctions, qualified };
}

/** Detects `SELECT *`, `SELECT DISTINCT *`, `, *` and `alias.*` projections (not COUNT(*) or a * b). */
function hasStarProjection(toks: Token[]): boolean {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.type !== "operator" || t.value !== "*") continue;
    const prev = toks[i - 1];
    if (!prev) continue;
    if (prev.type === "word" && ["SELECT", "DISTINCT", "ALL"].includes(prev.value)) return true;
    if (prev.type === "punct" && (prev.value === "," || prev.value === ".")) {
      if (prev.value === ".") return true;
      // ", *" in a select list (not inside a function call like COALESCE(a, *) which is invalid anyway)
      return true;
    }
  }
  return false;
}
