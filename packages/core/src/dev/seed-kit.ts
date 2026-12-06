/**
 * Helpers for agent packs that generate deterministic dummy databases (development and tests only).
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Deterministic pseudo-random generator with convenience helpers. */
export class Rng {
  private a: number;
  constructor(seed: number) {
    this.a = seed >>> 0;
  }
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  between(min: number, max: number): number {
    return min + this.next() * (max - min);
  }
  int(min: number, max: number): number {
    return Math.floor(this.between(min, max + 1));
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)] as T;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  weighted<T>(items: readonly T[], weights: readonly number[]): T {
    const total = weights.reduce((x, y) => x + y, 0);
    let r = this.next() * total;
    for (let i = 0; i < items.length; i++) {
      r -= weights[i] ?? 0;
      if (r <= 0) return items[i] as T;
    }
    return items[items.length - 1] as T;
  }
  /** Roughly log-normal positive amount around `median`. */
  amount(median: number, spread = 1): number {
    const u = Math.max(1e-9, this.next());
    const v = this.next();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return round2(median * Math.exp(z * 0.6 * spread));
  }
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const DAY_MS = 86_400_000;
export const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
export const isoDate = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
export const isWeekday = (d: Date) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6;

/** Add business days (Mon–Fri). */
export function addBusinessDays(d: Date, n: number): Date {
  let x = d;
  let left = Math.abs(n);
  const step = n >= 0 ? 1 : -1;
  while (left > 0) {
    x = addDays(x, step);
    if (isWeekday(x)) left--;
  }
  return x;
}

/** Business days (Mon–Fri) from `start` to `end` inclusive. */
export function businessDays(start: Date, end: Date): Date[] {
  const out: Date[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) if (isWeekday(d)) out.push(d);
  return out;
}

/** Remove an existing database (and its journal files) and open a fresh one with the schema applied. */
export function freshDatabase(outPath: string, schemaSql: string): DatabaseSync {
  mkdirSync(path.dirname(outPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    if (existsSync(outPath + suffix)) rmSync(outPath + suffix);
  const db = new DatabaseSync(outPath);
  db.exec(schemaSql);
  return db;
}

/** Row counts of tables, for seed summaries. */
export function tableCounts(db: DatabaseSync, tables: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tables) out[t] = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return out;
}

/** Grant users access to everything in a dummy database (used for the local OS user in demos). */
export function grantAll(
  db: DatabaseSync,
  table: string,
  userColumn: string,
  keyColumn: string,
  users: string[],
): void {
  const ins = db.prepare(`INSERT OR IGNORE INTO ${table} (${userColumn}, ${keyColumn}) VALUES (?, '*')`);
  for (const u of users) if (u.trim()) ins.run(u.trim().toUpperCase());
}
