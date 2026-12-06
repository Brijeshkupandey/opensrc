/**
 * Copy a SQLite database (for example the AskSafe demo database) into a SQL Server schema.
 * Used to try AskSafe on SQL Server and by the adapter's tests. Needs a login that can create tables;
 * never point it at a production database.
 *
 * Type mapping: INTEGER → BIGINT, REAL → FLOAT (the same binary floating point SQLite uses), TEXT columns whose
 * name ends in _DATE → DATE, other TEXT → NVARCHAR(255) (NVARCHAR(MAX) when longer) with a binary collation so
 * text compares and sorts like SQLite. Primary keys, foreign keys and indexes are recreated.
 */
import { DatabaseSync } from "node:sqlite";
import sql from "mssql";
import { assertIdentifier } from "@asksafe/core";
import { parseConnection } from "./sqlserver.js";

export interface ImportResult {
  tables: Record<string, number>;
}

interface ColInfo {
  name: string;
  type: string;
  notnull: number;
  pk: number;
}

export async function importSqliteIntoSqlServer(
  sqlitePath: string,
  url: string,
  opts: { schema?: string; replace?: boolean } = {},
): Promise<ImportResult> {
  const schema = assertIdentifier(opts.schema ?? "dbo");
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const pool = new sql.ConnectionPool(parseConnection(url, 2) as sql.config);
  await pool.connect();
  const q = (text: string) => pool.request().batch(text);
  const result: ImportResult = { tables: {} };
  try {
    await q(`IF SCHEMA_ID('${schema}') IS NULL EXEC('CREATE SCHEMA "${schema}"')`);
    const tables = (
      src
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((t) => assertIdentifier(t.name));
    if (opts.replace) {
      // Foreign keys first, then the tables.
      for (const t of tables)
        await q(`IF OBJECT_ID('"${schema}"."${t}"', 'U') IS NOT NULL BEGIN
          DECLARE @s NVARCHAR(MAX) = N'';
          SELECT @s += N'ALTER TABLE "${schema}"."${t}" DROP CONSTRAINT "' + name + N'";'
            FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID('"${schema}"."${t}"');
          EXEC sp_executesql @s;
        END`);
      for (const t of tables) await q(`DROP TABLE IF EXISTS "${schema}"."${t}"`);
    }
    for (const t of tables) {
      const cols = src.prepare(`PRAGMA table_info(${t})`).all() as unknown as ColInfo[];
      const rows = src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
      const longest = (n: string) => rows.reduce((m, r) => Math.max(m, String(r[n] ?? "").length), 0);
      const pk = cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => assertIdentifier(c.name));
      const msType = (c: ColInfo): string => {
        const ty = c.type.toUpperCase();
        if (ty.includes("INT")) return "BIGINT";
        if (ty.includes("REAL") || ty.includes("FLOA") || ty.includes("DOUB") || ty.includes("NUM"))
          return "FLOAT";
        if (/_DATE$/i.test(c.name)) return "DATE";
        const len = longest(c.name) > 255 && !pk.includes(c.name) ? "MAX" : "255";
        return `NVARCHAR(${len}) COLLATE Latin1_General_100_BIN2`;
      };
      const defs = cols.map(
        (c) => `"${assertIdentifier(c.name)}" ${msType(c)}${c.notnull ? " NOT NULL" : ""}`,
      );
      if (pk.length) defs.push(`PRIMARY KEY (${pk.map((p) => `"${p}"`).join(", ")})`);
      await q(`CREATE TABLE "${schema}"."${t}" (${defs.join(", ")})`);
      const names = cols.map((c) => assertIdentifier(c.name));
      // Table-valued inserts are limited to 1000 rows and 2100 parameters per statement.
      const batch = Math.max(1, Math.min(1000, Math.floor(2000 / Math.max(1, names.length))));
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        const req = pool.request();
        let p = 0;
        const tuples = chunk.map((r) => {
          const ph = names.map((n, ci) => {
            const v = r[n];
            const name = `p${p++}`;
            const ty = msType(cols[ci]!);
            const value = typeof v === "bigint" ? Number(v) : v;
            if (ty === "BIGINT") req.input(name, sql.BigInt, value);
            else if (ty === "FLOAT") req.input(name, sql.Float, value);
            else if (ty === "DATE") req.input(name, sql.NVarChar(10), value);
            else req.input(name, sql.NVarChar(sql.MAX), value);
            return `@${name}`;
          });
          return `(${ph.join(", ")})`;
        });
        await req.query(
          `INSERT INTO "${schema}"."${t}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES ${tuples.join(", ")}`,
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
          `ALTER TABLE "${schema}"."${t}" ADD CONSTRAINT "fk_${t}_${i}" FOREIGN KEY ("${assertIdentifier(f.from)}") REFERENCES "${schema}"."${assertIdentifier(f.table)}" ("${assertIdentifier(f.to)}")`,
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
          await q(
            `CREATE INDEX "${assertIdentifier(ix.name)}" ON "${schema}"."${t}" (${colsList.join(", ")})`,
          );
        }
      }
    }
    return result;
  } finally {
    src.close();
    await pool.close();
  }
}
