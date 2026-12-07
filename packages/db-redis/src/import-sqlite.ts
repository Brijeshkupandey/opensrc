/**
 * Copy a SQLite database (for example the AskSafe demo database) into Redis as one Hash per row:
 * table SALES_ORDERS, row with ORDER_ID 1001 → key `sales_orders:1001` with one field per non-null column.
 * Used to try AskSafe on Redis and by the adapter's tests. It WRITES to Redis: use a test database and an
 * account that may write, never the read-only account AskSafe uses, and never production.
 *
 * Returns the matching mapping (column types from the SQLite schema), ready to save as redis-tables.yaml.
 */
import { DatabaseSync } from "node:sqlite";
import { createClient } from "redis";
import { assertIdentifier } from "@asksafe/core";
import { parseMapping, type ColumnType, type RedisMapping } from "./mapping.js";

export interface RedisImportResult {
  tables: Record<string, number>;
  mapping: RedisMapping;
}

interface ColInfo {
  name: string;
  type: string;
  pk: number;
}

const typeOf = (c: ColInfo): ColumnType => {
  const t = c.type.toUpperCase();
  if (t.includes("INT")) return "integer";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB") || t.includes("NUM")) return "real";
  if (/_DATE$/i.test(c.name)) return "date";
  return "text";
};

export async function importSqliteIntoRedis(
  sqlitePath: string,
  url: string,
  opts: { prefix?: string; replace?: boolean } = {},
): Promise<RedisImportResult> {
  const prefix = opts.prefix ?? "";
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const client = createClient({ url, RESP: 2, socket: { reconnectStrategy: false } });
  client.on("error", () => undefined);
  await client.connect();
  const result: RedisImportResult = { tables: {}, mapping: undefined as unknown as RedisMapping };
  const tables: Record<string, unknown> = {};
  try {
    const names = (
      src
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((t) => assertIdentifier(t.name));
    for (const t of names) {
      const cols = src.prepare(`PRAGMA table_info(${t})`).all() as unknown as ColInfo[];
      const pk = cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      const keyPrefix = `${prefix}${t.toLowerCase()}`;
      if (opts.replace) {
        let cursor = "0";
        do {
          const [next, found] = (await client.sendCommand([
            "SCAN",
            cursor,
            "MATCH",
            `${keyPrefix}:*`,
            "COUNT",
            "1000",
          ])) as [string, string[]];
          cursor = next;
          if (found.length) await client.sendCommand(["UNLINK", ...found]);
        } while (cursor !== "0");
      }
      const rows = src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
      for (let i = 0; i < rows.length; i += 500) {
        await Promise.all(
          rows.slice(i, i + 500).map((r, j) => {
            const id = pk.length ? pk.map((p) => String(r[p])).join("-") : String(i + j + 1);
            const fields: string[] = [];
            for (const c of cols) {
              const v = r[c.name];
              if (v !== null && v !== undefined)
                fields.push(c.name, String(typeof v === "bigint" ? Number(v) : v));
            }
            return client.sendCommand(["HSET", `${keyPrefix}:${id}`, ...fields]);
          }),
        );
      }
      result.tables[t] = rows.length;
      const fks = src.prepare(`PRAGMA foreign_key_list(${t})`).all() as {
        table: string;
        from: string;
        to: string;
      }[];
      tables[t] = {
        keys: `${keyPrefix}:*`,
        type: "hash",
        primaryKey: pk,
        columns: Object.fromEntries(cols.map((c) => [c.name, typeOf(c)])),
        references: Object.fromEntries(fks.map((f) => [f.from, `${f.table}.${f.to}`])),
      };
    }
    result.mapping = parseMapping({ tables }, "Imported Redis mapping");
    return result;
  } finally {
    src.close();
    await client.close().catch(() => undefined);
  }
}
