/**
 * Copy a SQLite database (for example the AskSafe demo database) into a PostgreSQL schema.
 * Used to try AskSafe on Postgres and by the adapter's tests. Needs a role that can create tables;
 * never point it at a production database.
 *
 * Type mapping: INTEGER → BIGINT, REAL → NUMERIC, TEXT columns whose name ends in _DATE → DATE,
 * other TEXT → TEXT. Primary keys, foreign keys and indexes are recreated.
 */
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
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

const pgType = (c: ColInfo): string => {
  const t = c.type.toUpperCase();
  if (t.includes("INT")) return "BIGINT";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB") || t.includes("NUM")) return "NUMERIC";
  if (/_DATE$/i.test(c.name)) return "DATE";
  return "TEXT";
};

export async function importSqliteIntoPostgres(
  sqlitePath: string,
  url: string,
  opts: { schema?: string; replace?: boolean } = {},
): Promise<ImportResult> {
  const schema = assertIdentifier(opts.schema ?? "public");
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const client = new pg.Client({ connectionString: url, application_name: "asksafe-import" });
  await client.connect();
  const result: ImportResult = { tables: {} };
  try {
    const tables = (
      src
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as {
        name: string;
      }[]
    ).map((t) => assertIdentifier(t.name));
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    if (opts.replace)
      for (const t of tables) await client.query(`DROP TABLE IF EXISTS ${schema}.${t} CASCADE`);
    for (const t of tables) {
      const cols = src.prepare(`PRAGMA table_info(${t})`).all() as unknown as ColInfo[];
      const pk = cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => assertIdentifier(c.name));
      const defs = cols.map((c) => `${assertIdentifier(c.name)} ${pgType(c)}${c.notnull ? " NOT NULL" : ""}`);
      if (pk.length) defs.push(`PRIMARY KEY (${pk.join(", ")})`);
      await client.query(`CREATE TABLE ${schema}.${t} (${defs.join(", ")})`);
      const names = cols.map((c) => assertIdentifier(c.name));
      const rows = src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
      const batch = Math.max(1, Math.floor(30_000 / Math.max(1, names.length)));
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        const values: unknown[] = [];
        const tuples = chunk.map((r) => {
          const ph = names.map((n) => {
            const v = r[n];
            values.push(typeof v === "bigint" ? Number(v) : v);
            return `$${values.length}`;
          });
          return `(${ph.join(", ")})`;
        });
        await client.query(
          `INSERT INTO ${schema}.${t} (${names.join(", ")}) VALUES ${tuples.join(", ")}`,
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
        await client.query(
          `ALTER TABLE ${schema}.${t} ADD CONSTRAINT fk_${t}_${i} FOREIGN KEY (${assertIdentifier(f.from)}) REFERENCES ${schema}.${assertIdentifier(f.table)} (${assertIdentifier(f.to)})`,
        );
      const idx = src
        .prepare(
          `SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(t) as { name: string; sql: string }[];
      for (const ix of idx) {
        const m = /\(([^)]+)\)\s*$/.exec(ix.sql);
        if (m) {
          const colsList = m[1]!.split(",").map((c) => assertIdentifier(c.trim()));
          await client.query(
            `CREATE INDEX ${assertIdentifier(ix.name)} ON ${schema}.${t} (${colsList.join(", ")})`,
          );
        }
      }
    }
    await client.query("COMMIT");
    await client.query(`ANALYZE`);
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    src.close();
    await client.end();
  }
}
