/**
 * Builds a SQLite file from the mapped Redis keys. Queries then run on this file with the normal
 * read-only SQLite engine, so every SQL guard, row security and masking rule applies unchanged.
 */
import { DatabaseSync } from "node:sqlite";
import { DataSourceError } from "@asksafe/core";
import {
  columnsOf,
  type ColumnSpec,
  type ColumnType,
  type RedisMapping,
  type TableMapping,
} from "./mapping.js";
import type { RedisReader } from "./reader.js";

export interface SnapshotStats {
  tables: Record<string, number>;
  builtAt: Date;
  elapsedMs: number;
}

const SQL_TYPE: Record<ColumnType, string> = {
  text: "TEXT",
  integer: "INTEGER",
  real: "REAL",
  date: "DATE",
  boolean: "BOOLEAN",
};

/** Read a field by name (any case) or a dotted path into nested objects. */
export function pick(record: unknown, field: string): unknown {
  let cur: unknown = record;
  for (const part of field.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    const obj = cur as Record<string, unknown>;
    if (part in obj) cur = obj[part];
    else {
      const lower = part.toLowerCase();
      const k = Object.keys(obj).find((x) => x.toLowerCase() === lower);
      if (k === undefined) return undefined;
      cur = obj[k];
    }
  }
  return cur;
}

/** Convert a Redis value to the column's SQLite value; anything that does not fit becomes NULL. */
export function convert(v: unknown, type: ColumnType): string | number | null {
  if (v === undefined || v === null || v === "") return null;
  const s = typeof v === "string" ? v.trim() : v;
  switch (type) {
    case "integer": {
      const n = typeof s === "number" ? s : /^[+-]?\d+(\.0+)?$/.test(String(s)) ? Number(s) : NaN;
      return Number.isSafeInteger(Math.trunc(n)) && Number.isFinite(n) && Number.isInteger(n) ? n : null;
    }
    case "real": {
      const n =
        typeof s === "number"
          ? s
          : /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(String(s))
            ? Number(s)
            : NaN;
      return Number.isFinite(n) ? n : null;
    }
    case "boolean": {
      const t = String(s).toLowerCase();
      if (s === true || ["true", "1", "yes", "y"].includes(t)) return 1;
      if (s === false || ["false", "0", "no", "n"].includes(t)) return 0;
      return null;
    }
    case "date": {
      const t = String(s);
      if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
      if (/^\d{10}(\d{3})?$/.test(t)) {
        const ms = t.length === 10 ? Number(t) * 1000 : Number(t);
        return new Date(ms).toISOString().slice(0, 10);
      }
      return null;
    }
    default:
      return typeof s === "object" ? JSON.stringify(s) : String(s);
  }
}

export async function readRecord(
  reader: RedisReader,
  t: Pick<TableMapping, "type">,
  key: string,
): Promise<unknown> {
  if (t.type === "hash") return reader.hash(key);
  if (t.type === "json") return reader.json(key);
  const text = await reader.string(key);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // not JSON: a plain string value
  }
  return { value: text };
}

function rowFor(
  record: unknown,
  key: string,
  cols: ColumnSpec[],
  t: TableMapping,
): (string | number | null)[] {
  const suffix = key.slice(key.lastIndexOf(":") + 1);
  return cols.map((c) => convert(c.name === t.keyColumn ? suffix : pick(record, c.field), c.type));
}

/** Read every mapped table from Redis into a new SQLite file at `file`. */
export async function buildSnapshot(
  reader: RedisReader,
  mapping: RedisMapping,
  file: string,
): Promise<SnapshotStats> {
  const started = Date.now();
  // References are described for the catalogue, not enforced: Redis data has no such constraints.
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  const stats: SnapshotStats = { tables: {}, builtAt: new Date(), elapsedMs: 0 };
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
    for (const [name, t] of Object.entries(mapping.tables)) {
      const cols = columnsOf(t);
      const defs = cols.map((c) => {
        const ref = t.references[c.name];
        const [rt, rc] = ref ? ref.split(".") : [];
        return `"${c.name}" ${SQL_TYPE[c.type]}${ref ? ` REFERENCES "${rt}"("${rc}")` : ""}`;
      });
      if (t.primaryKey.length) defs.push(`PRIMARY KEY (${t.primaryKey.map((p) => `"${p}"`).join(", ")})`);
      db.exec(`CREATE TABLE "${name}" (${defs.join(", ")})`);

      const { keys, overLimit } = await reader.scan(t.keys, mapping.maxKeysPerTable);
      if (overLimit)
        throw new DataSourceError(
          "DB_ERROR",
          `Redis table ${name} has more than ${mapping.maxKeysPerTable} keys (${t.keys}). AskSafe does not answer from ` +
            `partial data: raise maxKeysPerTable in the mapping file or narrow the key pattern.`,
        );
      const insert = db.prepare(
        `INSERT OR REPLACE INTO "${name}" (${cols.map((c) => `"${c.name}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      );
      const records = await reader.readMany(keys, (k) => readRecord(reader, t, k));
      db.exec("BEGIN");
      let n = 0;
      records.forEach((rec, i) => {
        if (rec === null) return; // deleted between SCAN and read
        insert.run(...rowFor(rec, keys[i]!, cols, t));
        n++;
      });
      db.exec("COMMIT");
      stats.tables[name] = n;
    }
    stats.elapsedMs = Date.now() - started;
    return stats;
  } finally {
    db.close();
  }
}
