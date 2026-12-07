/**
 * Redis adapter tests need a Redis server (6.2+; Redis 8 or Redis Stack also runs the RedisJSON tests).
 * Set REDIS_TEST_URL to an account that may write (e.g. redis://default:secret@127.0.0.1:6379/0); without it
 * the live tests skip. Use a test server: setup replaces keys under the "t_" and "demo:" prefixes.
 *
 * Setup: seeds the SQLite demo database, copies it into Redis as hashes (keys t_<table>:<id>), saves the
 * matching mapping, and creates the ACL user "asksafe_reader" (password "reader") that may only read.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "redis";
import { importSqliteIntoRedis } from "../src/import-sqlite.js";
import { mappingYaml } from "../src/mapping.js";

const DATA = path.resolve(import.meta.dirname, "..", ".data");
export const SQLITE_DB = path.join(DATA, "test.db");
export const MAPPING_FILE = path.join(DATA, "redis-tables.yaml");
export const READER = { user: "asksafe_reader", password: "reader" };

export function readerUrl(admin: string): string {
  const u = new URL(admin);
  u.username = READER.user;
  u.password = READER.password;
  return u.toString();
}

export default async function setup() {
  const url = process.env.REDIS_TEST_URL;
  if (!url) return;
  mkdirSync(DATA, { recursive: true });
  const fixture = path.resolve(import.meta.dirname, "../../core/test/fixtures/sales/seed.ts");
  if (!existsSync(SQLITE_DB) || process.env.RESEED === "1") {
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "--import",
        "tsx",
        "-e",
        `import(${JSON.stringify(fixture)}).then((m) => m.seedDatabase(${JSON.stringify(SQLITE_DB)}, "2026-10-22"))`,
      ],
      { stdio: "inherit" },
    );
  }
  const r = await importSqliteIntoRedis(SQLITE_DB, url, { prefix: "t_", replace: true });
  // Keys are t_customers:…; the mapping names the tables CUSTOMERS, … like the vocabulary.
  writeFileSync(MAPPING_FILE, mappingYaml(r.mapping));
  const c = createClient({ url, RESP: 2 });
  await c.connect();
  try {
    await c.sendCommand([
      "ACL",
      "SETUSER",
      READER.user,
      "reset",
      "on",
      `>${READER.password}`,
      "~*",
      "&*",
      "-@all",
      "+@read",
      "+@connection",
      "-@dangerous",
    ]);
  } finally {
    await c.close();
  }
}
