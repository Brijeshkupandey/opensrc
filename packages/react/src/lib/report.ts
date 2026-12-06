import type { AgentResponse, ColumnMeta, ReportDefinition } from "@asksafe/core/contracts";

/** Default report for an answer (from the agent, or built from the columns). */
export function defaultReport(r: AgentResponse): ReportDefinition {
  if (r.reportDefinition) return r.reportDefinition;
  return {
    title: r.question.replace(/\?$/, ""),
    columns: r.columns.map((c) => ({ key: c.name, label: c.label, format: c.format, visible: true })),
    exportFormats: ["xlsx", "csv", "pdf"],
  };
}

/** Columns and rows as the report shows them: visible columns in report order, labels, sort. */
export function applyReport(
  r: AgentResponse,
  report: ReportDefinition,
): { columns: ColumnMeta[]; rows: Record<string, unknown>[] } {
  const byName = new Map(r.columns.map((c) => [c.name, c]));
  const columns: ColumnMeta[] = [];
  for (const rc of report.columns) {
    if (rc.visible === false) continue;
    const base = byName.get(rc.key);
    if (base) columns.push({ ...base, label: rc.label || base.label, format: rc.format ?? base.format });
  }
  let rows = r.rows;
  const sort = report.sort?.filter((s) => byName.has(s.key));
  if (sort?.length) {
    rows = [...rows].sort((a, b) => {
      for (const s of sort) {
        const x = a[s.key];
        const y = b[s.key];
        if (x === y) continue;
        const cmp =
          typeof x === "number" && typeof y === "number"
            ? x - y
            : String(x ?? "").localeCompare(String(y ?? ""));
        return s.direction === "desc" ? -cmp : cmp;
      }
      return 0;
    });
  }
  return { columns, rows };
}

// Customised reports are remembered per answer on this computer.
const key = (sessionId: string, seq: number) => `bdai.report.${sessionId}.${seq}`;

export function loadReport(sessionId: string, seq: number): ReportDefinition | undefined {
  try {
    const raw = localStorage.getItem(key(sessionId, seq));
    return raw ? (JSON.parse(raw) as ReportDefinition) : undefined;
  } catch {
    return undefined;
  }
}

export function storeReport(sessionId: string, seq: number, report: ReportDefinition): void {
  try {
    localStorage.setItem(key(sessionId, seq), JSON.stringify(report));
  } catch {
    // storage unavailable: the customisation lasts for this session only
  }
}
