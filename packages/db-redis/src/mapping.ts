/**
 * The Redis mapping file (`redis-tables.yaml`) says which keys form which table:
 *
 *   refreshSeconds: 60          # how old the snapshot may get before it is read again
 *   maxKeysPerTable: 100000     # refuse (instead of answering from partial data) above this
 *   tables:
 *     CUSTOMERS:
 *       keys: "customers:*"     # SCAN MATCH pattern
 *       type: hash              # hash | json (RedisJSON) | string (JSON text in a string key)
 *       primaryKey: [CUSTOMER_ID]
 *       keyColumn: CUSTOMER_ID  # optional: fill this column from the key's last ':' segment
 *       columns:
 *         CUSTOMER_ID: integer
 *         CUSTOMER_NAME: { type: text, field: name }      # field defaults to the column name (any case)
 *         CITY: { type: text, field: address.city }       # JSON values: dotted path
 *       references:
 *         REGION_ID: REGIONS.REGION_ID
 *
 * `asksafe init --db redis` drafts this file by sampling the keys (see inferMapping in infer.ts).
 */
import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { assertIdentifier, DataSourceError } from "@asksafe/core";

export const COLUMN_TYPES = ["text", "integer", "real", "date", "boolean"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const VALUE_TYPES = ["hash", "json", "string"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

const Identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "letters, digits and _ only");

const Column = z.union([
  z.enum(COLUMN_TYPES),
  z.object({ type: z.enum(COLUMN_TYPES), field: z.string().min(1).optional() }).strict(),
]);

const Table = z
  .object({
    keys: z
      .string()
      .min(1)
      .refine((p) => p !== "*", "use a prefix such as 'customers:*', not '*'"),
    type: z.enum(VALUE_TYPES).default("hash"),
    primaryKey: z.array(Identifier).default([]),
    keyColumn: Identifier.optional(),
    columns: z.record(Identifier, Column).refine((c) => Object.keys(c).length > 0, "at least one column"),
    references: z
      .record(Identifier, z.string().regex(/^[A-Za-z_]\w*\.[A-Za-z_]\w*$/, "TABLE.COLUMN"))
      .default({}),
  })
  .strict();

export const RedisMapping = z
  .object({
    refreshSeconds: z.number().int().min(0).max(86_400).default(60),
    maxKeysPerTable: z.number().int().positive().max(10_000_000).default(100_000),
    tables: z.record(Identifier, Table).refine((t) => Object.keys(t).length > 0, "at least one table"),
  })
  .strict();
export type RedisMapping = z.infer<typeof RedisMapping>;
export type TableMapping = RedisMapping["tables"][string];

export interface ColumnSpec {
  name: string;
  type: ColumnType;
  /** Field name in the hash or dotted path in the JSON document. */
  field: string;
}

/** Columns of a table with defaults applied. */
export function columnsOf(t: TableMapping): ColumnSpec[] {
  return Object.entries(t.columns).map(([name, c]) =>
    typeof c === "string" ? { name, type: c, field: name } : { name, type: c.type, field: c.field ?? name },
  );
}

/** Validate a parsed mapping; also checks that keys, primary keys and references name real columns. */
export function parseMapping(raw: unknown, source = "Redis mapping"): RedisMapping {
  const r = RedisMapping.safeParse(raw);
  if (!r.success)
    throw new DataSourceError(
      "DB_ERROR",
      `${source} is invalid: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  const m = r.data;
  for (const [name, t] of Object.entries(m.tables)) {
    assertIdentifier(name);
    const cols = new Set(Object.keys(t.columns));
    for (const c of [...t.primaryKey, ...(t.keyColumn ? [t.keyColumn] : []), ...Object.keys(t.references)])
      if (!cols.has(c)) throw new DataSourceError("DB_ERROR", `${source}: ${name} has no column ${c}.`);
    for (const ref of Object.values(t.references)) {
      const [rt, rc] = ref.split(".") as [string, string];
      if (!m.tables[rt]?.columns[rc])
        throw new DataSourceError("DB_ERROR", `${source}: ${name} references unknown ${ref}.`);
    }
  }
  return m;
}

export function loadMapping(file: string): RedisMapping {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new DataSourceError(
      "DB_ERROR",
      `Redis mapping file not found: ${file}. Create it with asksafe init --db redis.`,
    );
  }
  return parseMapping(parse(text), file);
}

export function mappingYaml(m: RedisMapping): string {
  const header =
    "# AskSafe Redis mapping: which keys form which table. Review the column types and remove what users\n" +
    "# should not query. Keys are read with read-only commands only (SCAN, TYPE, HGETALL, GET, JSON.GET).\n";
  const tables: Record<string, unknown> = {};
  for (const [name, t] of Object.entries(m.tables)) {
    const columns: Record<string, unknown> = {};
    for (const c of columnsOf(t))
      columns[c.name] = c.field === c.name ? c.type : { type: c.type, field: c.field };
    tables[name] = {
      keys: t.keys,
      type: t.type,
      ...(t.primaryKey.length ? { primaryKey: t.primaryKey } : {}),
      ...(t.keyColumn ? { keyColumn: t.keyColumn } : {}),
      columns,
      ...(Object.keys(t.references).length ? { references: t.references } : {}),
    };
  }
  return (
    header +
    stringify(
      { refreshSeconds: m.refreshSeconds, maxKeysPerTable: m.maxKeysPerTable, tables },
      { lineWidth: 110 },
    )
  );
}
