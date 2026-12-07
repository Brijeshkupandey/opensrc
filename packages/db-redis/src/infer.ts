/**
 * Drafts a mapping from a Redis database AskSafe has never seen: keys are grouped by prefix
 * (`customers:42` → table CUSTOMERS), value types are detected (Hash, RedisJSON, JSON strings), field types are
 * inferred from samples, the id field is found from the key, and `X_ID` columns become references.
 * Lists, sets, sorted sets and streams are skipped and reported.
 */
import { DataSourceError } from "@asksafe/core";
import { parseMapping, type ColumnType, type RedisMapping, type ValueType } from "./mapping.js";
import type { RedisReader } from "./reader.js";
import { readRecord } from "./snapshot.js";

export interface DraftOptions {
  /** Keys looked at to find the tables (default 1,000,000). */
  scanLimit?: number;
  /** Keys read per table to infer columns (default 200). */
  samplePerTable?: number;
}

export interface MappingDraft {
  mapping: RedisMapping;
  notes: string[];
}

const TYPE_OF: Record<string, ValueType> = { hash: "hash", "ReJSON-RL": "json", string: "string" };

/** SQL words that cannot be used as plain table or column names. */
const RESERVED = new Set(
  (
    "ADD ALL ALTER AND ANY AS ASC BETWEEN BY CASE CAST CHECK COLUMN CONSTRAINT CREATE CROSS CURRENT_DATE " +
    "CURRENT_TIME CURRENT_TIMESTAMP DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FETCH FOR " +
    "FOREIGN FROM FULL GROUP HAVING IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LIKE LIMIT NATURAL NOT " +
    "NULL OFFSET ON OR ORDER OUTER PRIMARY REFERENCES RIGHT ROW ROWS SELECT SET TABLE THEN TO TRUE UNION UNIQUE " +
    "UPDATE USER USING VALUES VIEW WHEN WHERE WITH"
  ).split(" "),
);

const nameFor = (raw: string, kind: "table" | "column" = "table"): string => {
  let n =
    raw
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase() || "T";
  if (!/^[A-Z_]/.test(n)) n = `T_${n}`;
  if (RESERVED.has(n)) n = kind === "table" ? `${n}S` : `${n}_FIELD`;
  return n.slice(0, 120);
};
const globEscape = (s: string) => s.replace(/[*?[\]\\]/g, (c) => `\\${c}`);

/** Flatten a JSON document into dotted paths (nested objects up to 3 levels; arrays stay as JSON text). */
function flatten(obj: Record<string, unknown>, prefix = "", depth = 0, out: Record<string, unknown> = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && depth < 2)
      flatten(v as Record<string, unknown>, p, depth + 1, out);
    else out[p] = v;
  }
  return out;
}

export function inferType(values: unknown[]): ColumnType {
  const vs = values
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map((v) => (typeof v === "string" ? v.trim() : v));
  if (vs.length === 0) return "text";
  if (vs.every((v) => typeof v === "boolean" || /^(true|false)$/i.test(String(v)))) return "boolean";
  if (vs.every((v) => /^[+-]?\d{1,15}$/.test(String(v)))) return "integer";
  if (vs.every((v) => typeof v === "number" || /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(String(v))))
    return "real";
  if (vs.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)))) return "date";
  return "text";
}

export async function draftMapping(reader: RedisReader, opts: DraftOptions = {}): Promise<MappingDraft> {
  const notes: string[] = [];
  const scanLimit = opts.scanLimit ?? 1_000_000;
  const sampleN = opts.samplePerTable ?? 200;
  // Walk the whole keyspace once, keeping only a small sample of keys per prefix in memory.
  const groups = new Map<string, string[]>();
  let loose = 0;
  const seen = await reader.scanEach(
    "*",
    (k) => {
      const i = k.lastIndexOf(":");
      if (i <= 0) loose++;
      else {
        const prefix = k.slice(0, i);
        const g = groups.get(prefix) ?? groups.set(prefix, []).get(prefix)!;
        if (g.length < sampleN) g.push(k);
      }
      return true;
    },
    scanLimit,
  );
  if (seen >= scanLimit)
    notes.push(`Looked at the first ${scanLimit} keys only; check that no table is missing.`);
  if (loose) notes.push(`${loose} key(s) without a "prefix:id" name were skipped.`);
  if (groups.size > 200)
    notes.push(`${groups.size} key prefixes found; only the 200 largest-looking were mapped.`);

  const tables: Record<string, Record<string, unknown>> = {};
  const pkOf = new Map<string, string>();
  const ordered = [...groups]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, 200);
  for (const [prefix, groupKeys] of ordered.sort(([a], [b]) => a.localeCompare(b))) {
    const sample = groupKeys.sort();
    const types = await reader.readMany(sample.slice(0, 20), (k) => reader.type(k));
    const counts = new Map<string, number>();
    for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1])[0]![0];
    const type = TYPE_OF[top];
    if (!type) {
      notes.push(`Skipped "${prefix}:*": ${top} values cannot be read as rows.`);
      continue;
    }
    let name = nameFor(prefix);
    while (tables[name]) name = `${name}_2`;
    const records = await reader.readMany(sample, (k) => readRecord(reader, { type }, k));
    const fields = new Map<string, unknown[]>();
    records.forEach((r) => {
      if (!r || typeof r !== "object") return;
      for (const [f, v] of Object.entries(flatten(r as Record<string, unknown>)))
        (fields.get(f) ?? fields.set(f, []).get(f)!).push(v);
    });
    if (fields.size === 0) {
      notes.push(`Skipped "${prefix}:*": no fields found.`);
      continue;
    }
    const columns: Record<string, { type: ColumnType; field: string }> = {};
    const used = new Set<string>();
    for (const [f, vals] of fields) {
      let col = nameFor(f, "column");
      while (used.has(col)) col = `${col}_2`;
      used.add(col);
      columns[col] = { type: inferType(vals), field: f };
    }
    // The id: a field equal to the key's last segment in every sample, else a column filled from the key.
    const suffixes = sample.map((k) => k.slice(k.lastIndexOf(":") + 1));
    const idCol = Object.entries(columns).find(([, c]) =>
      records.every(
        (r, i) => r && String(flatten(r as Record<string, unknown>)[c.field] ?? "") === suffixes[i],
      ),
    )?.[0];
    let keyColumn: string | undefined;
    let pk = idCol;
    if (!pk) {
      keyColumn = used.has("ID") ? "KEY_ID" : "ID";
      columns[keyColumn] = { type: inferType(suffixes), field: keyColumn };
      pk = keyColumn;
    }
    pkOf.set(name, pk);
    tables[name] = {
      keys: `${globEscape(prefix)}:*`,
      type,
      primaryKey: [pk],
      ...(keyColumn ? { keyColumn } : {}),
      columns,
      references: {},
    };
  }
  if (Object.keys(tables).length === 0)
    throw new DataSourceError(
      "DB_ERROR",
      "No Redis keys could be mapped to tables (expected names like customers:42).",
    );

  // References: CUSTOMER_ID in ORDERS → CUSTOMERS.CUSTOMER_ID (same name), or → CUSTOMER(S).ID.
  for (const [name, t] of Object.entries(tables)) {
    const cols = t.columns as Record<string, unknown>;
    for (const col of Object.keys(cols)) {
      if (col === pkOf.get(name) || !col.endsWith("_ID")) continue;
      for (const [other, opk] of pkOf) {
        if (other === name) continue;
        const stem = col.slice(0, -3);
        if (
          opk === col ||
          (opk === "ID" && (other === stem || other === `${stem}S` || other === `${stem}ES`))
        ) {
          (t.references as Record<string, string>)[col] = `${other}.${opk}`;
          break;
        }
      }
    }
  }
  return { mapping: parseMapping({ tables }, "Drafted Redis mapping"), notes };
}

export async function inferMapping(reader: RedisReader, opts?: DraftOptions): Promise<RedisMapping> {
  return (await draftMapping(reader, opts)).mapping;
}
