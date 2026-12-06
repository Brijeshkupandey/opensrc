/**
 * Copy a SQLite database (for example the AskSafe demo database) into a MySQL / MariaDB database.
 * Used to try AskSafe on MySQL and by the adapter's tests. Needs an account that can create tables;
 * never point it at a production database.
 *
 * Type mapping: INTEGER → BIGINT, REAL → DOUBLE (the same binary floating point SQLite uses), TEXT columns whose
 * name ends in _DATE → DATE, other TEXT → VARCHAR(255) (TEXT when longer). Tables use a binary collation so text
 * compares and sorts like SQLite. Primary keys, foreign keys and indexes are recreated.
 */
import { DatabaseSync } from "node:sqlite";
import mysql from "mysql2/promise";
import { assertIdentifier } from "@asksafe/core";

export interface ImportResult {
  tables: Record<string, number>;
}

interface ColInfo {
  name: string;
  type: string;
  notnull: number;
  pk: number;
}

export async function importSqliteIntoMysql(
  sqlitePath: string,
  url: string,
  opts: { database?: string; replace?: boolean } = {},
): Promise<ImportResult> {
  const parsed = new URL(url);
  const database = assertIdentifier(opts.database ?? decodeURIComponent(parsed.pathname.replace(/^\//, "")));
  parsed.pathname = "/";
  parsed.protocol = "mysql:";
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const conn = await mysql.createConnection({ uri: parsed.toString(), multipleStatements: false });
  const q = (sql: string, values?: unknown[]) => conn.query(sql, values);
  const result: ImportResult = { tables: {} };
  try {
    await q("SET SESSION sql_mode = 'ANSI,NO_BACKSLASH_ESCAPES'");
    await q(`CREATE DATABASE IF NOT EXISTS "${database}" CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await q(`USE "${database}"`);
    await q("SET FOREIGN_KEY_CHECKS = 0");
    const tables = (
      src
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((t) => assertIdentifier(t.name));
    if (opts.replace) for (const t of tables) await q(`DROP TABLE IF EXISTS "${t}"`);
    for (const t of tables) {
      const cols = src.prepare(`PRAGMA table_info(${t})`).all() as unknown as ColInfo[];
      const rows = src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
      const longest = (n: string) => rows.reduce((m, r) => Math.max(m, String(r[n] ?? "").length), 0);
      const pk = cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => assertIdentifier(c.name));
      const myType = (c: ColInfo): string => {
        const ty = c.type.toUpperCase();
        if (ty.includes("INT")) return "BIGINT";
        if (ty.includes("REAL") || ty.includes("FLOA") || ty.includes("DOUB") || ty.includes("NUM"))
          return "DOUBLE";
        if (/_DATE$/i.test(c.name)) return "DATE";
        return longest(c.name) > 255 && !pk.includes(c.name) ? "TEXT" : "VARCHAR(255)";
      };
      const defs = cols.map(
        (c) => `"${assertIdentifier(c.name)}" ${myType(c)}${c.notnull ? " NOT NULL" : ""}`,
      );
      if (pk.length) defs.push(`PRIMARY KEY (${pk.map((p) => `"${p}"`).join(", ")})`);
      await q(`CREATE TABLE "${t}" (${defs.join(", ")}) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      const names = cols.map((c) => assertIdentifier(c.name));
      const batch = Math.max(1, Math.floor(30_000 / Math.max(1, names.length)));
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        const values: unknown[] = [];
        const tuples = chunk.map((r) => {
          for (const n of names) {
            const v = r[n];
            values.push(typeof v === "bigint" ? Number(v) : v);
          }
          return `(${names.map(() => "?").join(", ")})`;
        });
        await q(
          `INSERT INTO "${t}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES ${tuples.join(", ")}`,
          values,
        );
      }
      result.tables[t] = rows.length;
    }
    for (const t of tables) {
      const fks = src.prepare(`PRAGMA foreign_key_list(${t})`).all() as {
        table: string;
        from: string;
        to: string;
      }[];
      for (const [i, f] of fks.entries())
        await q(
          `ALTER TABLE "${t}" ADD CONSTRAINT "fk_${t}_${i}" FOREIGN KEY ("${assertIdentifier(f.from)}") REFERENCES "${assertIdentifier(f.table)}" ("${assertIdentifier(f.to)}")`,
        );
      const idx = src
        .prepare(
          `SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(t) as { name: string; sql: string }[];
      for (const ix of idx) {
        const m = /\(([^)]+)\)\s*$/.exec(ix.sql);
        if (m) {
          const colsList = m[1]!.split(",").map((c) => `"${assertIdentifier(c.trim())}"`);
          await q(`CREATE INDEX "${assertIdentifier(ix.name)}" ON "${t}" (${colsList.join(", ")})`);
        }
      }
    }
    await q("SET FOREIGN_KEY_CHECKS = 1");
    for (const t of tables) await q(`ANALYZE TABLE "${t}"`);
    return result;
  } finally {
    src.close();
    await conn.end();
  }
}
