/**
 * Report exports driven by the ReportDefinition: CSV, Excel (.xlsx) and a printable HTML report
 * (open in a browser → Print → Save as PDF; the desktop app will produce PDF directly with printToPDF).
 * The same functions will be used by the desktop app's "Download" button.
 */
import { writeFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import type { AgentResponse, ColumnFormat, ColumnMeta, ReportDefinition } from "../contracts.js";

export type ReportFileFormat = "csv" | "xlsx" | "html";

export interface ExportInput {
  question: string;
  summary: string;
  columns: ColumnMeta[];
  rows: Record<string, unknown>[];
  reportDefinition?: ReportDefinition;
  sql?: string;
  assumptions?: string[];
  definitionsUsed?: { term: string; definition: string }[];
  generatedAt?: Date;
  /** Data classification label (e.g. "Confidential – Internal") printed on every export. */
  classification?: string;
  /** Put the classification as the first line of CSV files. */
  csvLabelLine?: boolean;
  /** Product name recorded as the file's author/creator. */
  product?: string;
  /** User who generated the file (shown in the report footer / About sheet). */
  preparedBy?: string;
}

export const fromResponse = (r: AgentResponse): ExportInput => ({
  question: r.question,
  summary: r.summary,
  columns: r.columns,
  rows: r.rows,
  reportDefinition: r.reportDefinition,
  sql: r.sql,
  assumptions: r.assumptions,
  definitionsUsed: r.definitionsUsed,
});

/** Visible columns in report order, with labels and formats. */
function reportColumns(input: ExportInput): { key: string; label: string; format?: ColumnFormat }[] {
  const def = input.reportDefinition;
  if (def?.columns.length) {
    return def.columns
      .filter((c) => c.visible !== false)
      .map((c) => ({ key: c.key, label: c.label, format: c.format }));
  }
  return input.columns.map((c) => ({ key: c.name, label: c.label, format: c.format }));
}

/** Rows sorted per the report definition (stable). */
function reportRows(input: ExportInput): Record<string, unknown>[] {
  const sort = input.reportDefinition?.sort;
  if (!sort?.length) return input.rows;
  return [...input.rows].sort((a, b) => {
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

export function titleOf(input: ExportInput): string {
  return input.reportDefinition?.title ?? input.question;
}

/** Safe file name from the report title. */
export function fileNameFor(input: ExportInput, format: ReportFileFormat): string {
  const base =
    titleOf(input)
      .replace(/[^\w\- ]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60) || "report";
  return `${base}.${format}`;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const BOM = String.fromCharCode(0xfeff);

export function toCsv(input: ExportInput): string {
  const cols = reportColumns(input);
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map((c) => esc(c.label)).join(",")];
  if (input.csvLabelLine && input.classification)
    lines.unshift(esc(`Classification: ${input.classification}`));
  for (const r of reportRows(input)) lines.push(cols.map((c) => esc(r[c.key])).join(","));
  // Byte-order mark so Excel opens UTF-8 correctly.
  return `${BOM}${lines.join("\r\n")}\r\n`;
}

// ---------------------------------------------------------------------------
// Excel
// ---------------------------------------------------------------------------

const EXCEL_FORMATS: Partial<Record<ColumnFormat, string>> = {
  // Amounts carry no currency symbol: data may be multi-currency, with the currency in its own column.
  currency: "#,##0.00",
  percent: "0.0%",
  integer: "#,##0",
  decimal: "#,##0.00",
  date: "yyyy-mm-dd",
};

export async function toXlsx(input: ExportInput): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = input.product ?? "AskSafe";
  if (input.classification) {
    wb.keywords = input.classification;
    wb.category = input.classification;
    wb.subject = `${input.classification} — ${titleOf(input)}`;
  }
  wb.created = input.generatedAt ?? new Date();
  const cols = reportColumns(input);

  const ws = wb.addWorksheet("Report", { views: [{ state: "frozen", ySplit: 4 }] });
  ws.getCell("A1").value = titleOf(input);
  ws.getCell("A1").font = { bold: true, size: 14 };
  ws.getCell("A2").value = input.summary;
  ws.getCell("A2").alignment = { wrapText: true, vertical: "top" };
  ws.mergeCells(2, 1, 2, Math.max(cols.length, 1));
  ws.getRow(2).height = Math.min(120, 15 * Math.ceil(input.summary.length / 110));
  ws.getCell("A3").value = [
    input.classification ? input.classification.toUpperCase() : undefined,
    `Generated ${(input.generatedAt ?? new Date()).toISOString().slice(0, 16).replace("T", " ")}`,
    input.preparedBy ? `by ${input.preparedBy}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  if (input.classification) {
    ws.headerFooter.oddHeader = `&L&B${input.classification.replace(/&/g, "&&")}`;
    ws.headerFooter.oddFooter = `&L${input.classification.replace(/&/g, "&&")}&RPage &P of &N`;
  }
  ws.getCell("A3").font = { italic: true, color: { argb: "FF666666" } };

  const header = ws.getRow(4);
  cols.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c.label;
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E79" } };
    cell.alignment = { vertical: "middle" };
  });

  for (const r of reportRows(input)) {
    ws.addRow(
      cols.map((c) => {
        const v = r[c.key];
        if (c.format === "date" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v))
          return new Date(`${v}T00:00:00Z`);
        return v ?? null;
      }),
    );
  }
  cols.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    const fmt = c.format ? EXCEL_FORMATS[c.format] : undefined;
    if (fmt) col.numFmt = fmt;
    const longest = Math.max(
      c.label.length,
      ...input.rows.slice(0, 200).map((r) => String(r[c.key] ?? "").length),
    );
    col.width = Math.min(50, Math.max(10, longest + 3));
  });
  if (cols.length) ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } };

  const about = wb.addWorksheet("About");
  about.columns = [{ width: 22 }, { width: 100 }];
  const add = (k: string, v: string) => {
    const row = about.addRow([k, v]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).alignment = { wrapText: true, vertical: "top" };
  };
  if (input.classification) add("Classification", input.classification);
  if (input.preparedBy) add("Prepared by", input.preparedBy);
  add("Question", input.question);
  add("Answer", input.summary);
  for (const a of input.assumptions ?? []) add("Assumption", a);
  for (const d of input.definitionsUsed ?? []) add(d.term, d.definition);
  if (input.sql) add("SQL", input.sql);
  add("Rows", String(input.rows.length));

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------------------------------------------------------------------------
// HTML (printable; Save as PDF from the browser)
// ---------------------------------------------------------------------------

const escHtml = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export function formatCell(v: unknown, format?: ColumnFormat): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "number") return String(v);
  switch (format) {
    case "currency":
      return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "percent":
      return `${(v * 100).toFixed(1)}%`;
    case "integer":
      return Math.round(v).toLocaleString("en-US");
    default:
      return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
}

function svgChart(input: ExportInput): string {
  const chart = input.reportDefinition?.chart;
  if (!chart || chart.type === "table" || !input.rows.length) return "";
  const yKey = chart.y[0]!;
  const rows = reportRows(input).slice(0, 30);
  const values = rows.map((r) => (typeof r[yKey] === "number" ? (r[yKey] as number) : 0));
  if (chart.type === "pie") return svgPie(input, rows, values, chart.x);
  const max = Math.max(...values, 0) || 1;
  const W = 760,
    H = 300,
    L = 70,
    B = 70,
    T = 20;
  const plotW = W - L - 20,
    plotH = H - T - B;
  const step = plotW / rows.length;
  const yFmt = input.columns.find((c) => c.name === yKey)?.format;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const y = T + plotH - f * plotH;
    return `<line x1="${L}" x2="${W - 20}" y1="${y}" y2="${y}" stroke="#e5e7eb"/><text x="${L - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#6b7280">${escHtml(formatCell(max * f, yFmt === "percent" ? "percent" : "integer"))}</text>`;
  });
  const labels = rows.map((r, i) => {
    const x = L + step * i + step / 2;
    return `<text transform="translate(${x},${T + plotH + 12}) rotate(35)" font-size="10" fill="#374151">${escHtml(String(r[chart.x] ?? "").slice(0, 18))}</text>`;
  });
  let marks: string;
  if (chart.type === "line" || chart.type === "area") {
    const pts = values.map((v, i) => `${L + step * i + step / 2},${T + plotH - (v / max) * plotH}`).join(" ");
    marks = `<polyline points="${pts}" fill="none" stroke="#1f4e79" stroke-width="2.5"/>`;
  } else {
    marks = values
      .map((v, i) => {
        const h = (v / max) * plotH;
        return `<rect x="${L + step * i + step * 0.15}" y="${T + plotH - h}" width="${step * 0.7}" height="${h}" fill="#1f4e79" rx="2"/>`;
      })
      .join("");
  }
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${escHtml(titleOf(input))} chart">${ticks.join("")}${marks}${labels.join("")}</svg>`;
}

const PIE_COLORS = ["#1f4e79", "#2e86c1", "#48c9b0", "#f4d03f", "#eb984e", "#cd6155", "#8e7cc3", "#7f8c8d"];

function svgPie(input: ExportInput, rows: Record<string, unknown>[], values: number[], xKey: string): string {
  const positive = values.map((v) => Math.max(0, v));
  const total = positive.reduce((a, b) => a + b, 0) || 1;
  const cx = 150,
    cy = 150,
    r = 120;
  let angle = -Math.PI / 2;
  const slices: string[] = [];
  const legend: string[] = [];
  positive.forEach((v, i) => {
    const color = PIE_COLORS[i % PIE_COLORS.length]!;
    const share = v / total;
    const end = angle + share * Math.PI * 2;
    const p = (a: number) => `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`;
    slices.push(
      share >= 0.9999
        ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`
        : `<path d="M${cx},${cy} L${p(angle)} A${r},${r} 0 ${share > 0.5 ? 1 : 0} 1 ${p(end)} Z" fill="${color}" stroke="#fff" stroke-width="1"/>`,
    );
    const y = 30 + i * 22;
    legend.push(
      `<rect x="330" y="${y - 10}" width="12" height="12" fill="${color}" rx="2"/><text x="350" y="${y}" font-size="12" fill="#374151">${escHtml(String(rows[i]?.[xKey] ?? "").slice(0, 30))} — ${(share * 100).toFixed(1)}%</text>`,
    );
    angle = end;
  });
  const H = Math.max(300, 40 + rows.length * 22);
  return `<svg viewBox="0 0 760 ${H}" width="100%" role="img" aria-label="${escHtml(titleOf(input))} chart">${slices.join("")}${legend.join("")}</svg>`;
}

export function toHtml(input: ExportInput): string {
  const cols = reportColumns(input);
  const rows = reportRows(input);
  const isNum = (k: string) => input.columns.find((c) => c.name === k)?.type === "number";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(titleOf(input))}</title>
<style>
body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827;margin:32px;max-width:960px}
h1{font-size:22px;margin:0 0 4px} .meta{color:#6b7280;font-size:12px;margin-bottom:16px}
.summary{background:#f3f4f6;border-left:4px solid #1f4e79;padding:12px 16px;margin:16px 0;line-height:1.5}
table{border-collapse:collapse;width:100%;font-size:12px;margin-top:16px} th{background:#1f4e79;color:#fff;text-align:left;padding:6px 8px}
td{padding:5px 8px;border-bottom:1px solid #e5e7eb} td.n{text-align:right;font-variant-numeric:tabular-nums} tr:nth-child(even) td{background:#fafafa}
.notes{font-size:11px;color:#4b5563;margin-top:20px} code{white-space:pre-wrap;font-size:10px}
.cls{font-size:10px;font-weight:700;letter-spacing:.06em;color:#b91c1c;text-transform:uppercase}
.cls-foot{position:fixed;bottom:0;left:0;right:0;text-align:center;padding:4px 0;background:#fff}
@media print{body{margin:12mm} .noprint{display:none}}
</style></head><body>
${input.classification ? `<div class="cls">${escHtml(input.classification)}</div><div class="cls cls-foot">${escHtml(input.classification)}</div>` : ""}
<h1>${escHtml(titleOf(input))}</h1>
<div class="meta">${escHtml(input.reportDefinition?.description ?? input.question)} · Generated ${escHtml((input.generatedAt ?? new Date()).toISOString().slice(0, 16).replace("T", " "))} · ${rows.length} rows${input.preparedBy ? ` · by ${escHtml(input.preparedBy)}` : ""}</div>
<div class="summary">${escHtml(input.summary)}</div>
${svgChart(input)}
<table><thead><tr>${cols.map((c) => `<th>${escHtml(c.label)}</th>`).join("")}</tr></thead><tbody>
${rows.map((r) => `<tr>${cols.map((c) => `<td${isNum(c.key) ? ' class="n"' : ""}>${escHtml(formatCell(r[c.key], c.format))}</td>`).join("")}</tr>`).join("\n")}
</tbody></table>
<div class="notes">
${(input.assumptions ?? []).map((a) => `<div>Assumption: ${escHtml(a)}</div>`).join("")}
${(input.definitionsUsed ?? []).map((d) => `<div><b>${escHtml(d.term)}</b>: ${escHtml(d.definition)}</div>`).join("")}
${input.sql ? `<details class="noprint"><summary>SQL</summary><code>${escHtml(input.sql)}</code></details>` : ""}
</div></body></html>`;
}

/** Write a report file; returns the path written. */
export async function exportReport(
  input: ExportInput,
  format: ReportFileFormat,
  file: string,
): Promise<string> {
  if (format === "csv") await writeFile(file, toCsv(input), "utf8");
  else if (format === "xlsx") await writeFile(file, await toXlsx(input));
  else await writeFile(file, toHtml(input), "utf8");
  return file;
}
