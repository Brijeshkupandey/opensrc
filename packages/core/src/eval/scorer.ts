/**
 * Compares the agent's result with the reference result. Compares VALUES, not SQL text or column names,
 * so any correct query passes. Extra columns in the agent result are allowed.
 */
export type CompareMode = "ordered" | "set" | "scalar" | "contains";

export interface Table {
  columns: string[];
  rows: Record<string, unknown>[];
}

export interface ScoreResult {
  pass: boolean;
  reason: string;
}

const SCALES = [1, 100, 0.01];

function numEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.011, Math.abs(b) * 0.005);
}

function valueEq(a: unknown, b: unknown, scale = 1): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  const na =
    typeof a === "number"
      ? a
      : typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a))
        ? Number(a)
        : undefined;
  const nb = typeof b === "number" ? b : undefined;
  if (nb !== undefined && na !== undefined) return numEq(na * scale, nb);
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

const sortKey = (v: unknown) =>
  typeof v === "number"
    ? v.toFixed(6).padStart(24, "0")
    : String(v ?? "")
        .trim()
        .toLowerCase();

function columnValues(t: Table, col: string): unknown[] {
  return t.rows.map((r) => r[col]);
}

function columnsMatch(agentVals: unknown[], refVals: unknown[], ordered: boolean): number | undefined {
  if (agentVals.length !== refVals.length) return undefined;
  for (const scale of SCALES) {
    const a = ordered
      ? agentVals
      : [...agentVals].sort((x, y) =>
          sortKey(typeof x === "number" ? x * scale : x) < sortKey(typeof y === "number" ? y * scale : y)
            ? -1
            : 1,
        );
    const r = ordered ? refVals : [...refVals].sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1));
    if (a.every((v, i) => valueEq(v, r[i], scale))) return scale;
  }
  return undefined;
}

export function compareResults(
  agent: Table,
  ref: Table,
  mode: CompareMode,
  keyColumns?: string[],
): ScoreResult {
  if (mode === "scalar") {
    const refVal = ref.rows[0]?.[ref.columns[0]!];
    const first = agent.rows[0];
    if (!first) return { pass: false, reason: "Agent returned no rows." };
    const ok = Object.values(first).some((v) => SCALES.some((s) => valueEq(v, refVal, s)));
    return ok
      ? { pass: true, reason: "Value matches." }
      : { pass: false, reason: `Expected ${String(refVal)}, got ${JSON.stringify(first)}` };
  }

  if (mode === "contains") {
    const refRow = ref.rows[0] ?? {};
    const cells = agent.rows.flatMap((r) => Object.values(r));
    const missing = Object.entries(refRow).filter(
      ([, v]) => !cells.some((c) => SCALES.some((s) => valueEq(c, v, s))),
    );
    return missing.length === 0
      ? { pass: true, reason: "All reference values present." }
      : { pass: false, reason: `Missing values: ${missing.map(([k, v]) => `${k}=${String(v)}`).join(", ")}` };
  }

  const ordered = mode === "ordered";
  if (agent.rows.length !== ref.rows.length) {
    return { pass: false, reason: `Row count ${agent.rows.length}, expected ${ref.rows.length}.` };
  }
  const refCols = keyColumns?.length ? keyColumns : ref.columns;
  const used = new Set<string>();
  const mapping: { ref: string; agent: string; scale: number }[] = [];
  for (const rc of refCols) {
    const refVals = columnValues(ref, rc);
    let found: { agent: string; scale: number } | undefined;
    for (const ac of agent.columns) {
      if (used.has(ac)) continue;
      const scale = columnsMatch(columnValues(agent, ac), refVals, ordered);
      if (scale !== undefined) {
        found = { agent: ac, scale };
        break;
      }
    }
    if (!found) return { pass: false, reason: `No agent column matches reference column ${rc}.` };
    used.add(found.agent);
    mapping.push({ ref: rc, ...found });
  }

  if (!ordered && mapping.length > 1) {
    // Columns match individually; also check rows line up as tuples.
    const tuple = (r: Record<string, unknown>, side: "ref" | "agent") =>
      mapping
        .map((m) => {
          const v = side === "ref" ? r[m.ref] : r[m.agent];
          return typeof v === "number"
            ? (side === "agent" ? v * m.scale : v).toFixed(1)
            : String(v ?? "")
                .trim()
                .toLowerCase();
        })
        .join("|");
    const a = agent.rows.map((r) => tuple(r, "agent")).sort();
    const b = ref.rows.map((r) => tuple(r, "ref")).sort();
    const close = a.every((t, i) => {
      const x = t.split("|");
      const y = b[i]!.split("|");
      return x.every((v, j) => (Number.isNaN(Number(v)) ? v === y[j] : numEq(Number(v), Number(y[j]))));
    });
    if (!close) return { pass: false, reason: "Columns match but rows do not line up." };
  }
  return { pass: true, reason: `Matched ${mapping.length} column(s).` };
}
