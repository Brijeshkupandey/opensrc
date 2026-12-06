import type { AgentResponse, ColumnMeta } from "./contracts.js";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = c(1);
export const dim = c(2);
export const red = c(31);
export const green = c(32);
export const yellow = c(33);
export const cyan = c(36);

export function formatValue(v: unknown, col?: Pick<ColumnMeta, "format">): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "number") return String(v);
  switch (col?.format) {
    case "currency":
      return v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
    case "percent":
      return `${(v * 100).toFixed(1)}%`;
    case "integer":
      return Math.round(v).toLocaleString("en-US");
    case "decimal":
      return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    default:
      return Number.isInteger(v) ? String(v) : v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
}

export function renderTable(columns: ColumnMeta[], rows: Record<string, unknown>[], maxRows = 20): string {
  if (columns.length === 0) return "";
  const shown = rows.slice(0, maxRows);
  const cells = shown.map((r) => columns.map((col) => formatValue(r[col.name], col)));
  const headers = columns.map((col) => col.label);
  const widths = headers.map((h, i) =>
    Math.min(40, Math.max(h.length, ...cells.map((row) => row[i]!.length))),
  );
  const clip = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
  const isNum = columns.map((col) => col.type === "number");
  const line = (vals: string[]) =>
    vals
      .map((v, i) =>
        isNum[i] ? clip(v, widths[i]!).padStart(widths[i]!) : clip(v, widths[i]!).padEnd(widths[i]!),
      )
      .join("  ");
  const out = [bold(line(headers)), dim(widths.map((w) => "─".repeat(w)).join("  ")), ...cells.map(line)];
  if (rows.length > maxRows) out.push(dim(`… ${rows.length - maxRows} more rows`));
  return out.join("\n");
}

export function renderResponse(res: AgentResponse, opts: { showSql?: boolean } = {}): string {
  const out: string[] = [];
  const badge =
    res.status === "answered"
      ? green("● Answer")
      : res.status === "clarification_needed"
        ? yellow("? Clarification needed")
        : res.status === "refused"
          ? yellow("⊘ Not allowed")
          : red("✖ Error");
  out.push(badge, "", res.summary, "");
  if (res.rows.length) {
    out.push(renderTable(res.columns, res.rows), "");
    if (res.truncated) out.push(yellow(`Result limited to ${res.rowCount} rows.`), "");
  }
  if (res.assumptions.length)
    out.push(dim("Assumptions:"), ...res.assumptions.map((a) => dim(`  • ${a}`)), "");
  if (res.definitionsUsed.length)
    out.push(
      dim("Definitions used:"),
      ...res.definitionsUsed.map((d) => dim(`  • ${d.term}: ${d.definition}`)),
      "",
    );
  if (opts.showSql && res.sql) out.push(cyan("SQL:"), res.sql, "");
  if (res.reportDefinition?.chart)
    out.push(
      dim(
        `Report: "${res.reportDefinition.title}" — ${res.reportDefinition.chart.type} chart of ${res.reportDefinition.chart.y.join(", ")} by ${res.reportDefinition.chart.x}`,
      ),
    );
  if (res.error) out.push(red(`${res.error.code}: ${res.error.message}`));
  const tools = res.toolTrace.map((t) => (t.ok ? t.tool : `${t.tool}✗`)).join(" → ");
  out.push(
    dim(
      `${res.job ? `Job ${res.job.jobId} · ` : ""}${(res.timings.totalMs / 1000).toFixed(1)}s total · db ${res.timings.dbMs}ms · tools: ${tools || "none"}`,
    ),
  );
  return out.join("\n");
}

/** Short relative time for lists ("just now", "5 min ago", "2 h ago", "3 d ago", or the date). */
export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return iso.slice(0, 10);
}
