import type { ColumnFormat, ColumnMeta, ColumnType, ReportDefinition } from "../contracts.js";
import type { SemanticModel } from "../semantic/model.js";
import type { SubmitAnswerArgs } from "../tools/index.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

/** "TOTAL_REVENUE" -> "Total revenue" */
export function humanize(name: string): string {
  const s = name.replace(/_/g, " ").trim().toLowerCase();
  return s
    .replace(/\b(id|sku|aov|otd|ytd|qtd|usd|pct)\b/g, (m) => m.toUpperCase())
    .replace(/^./, (c) => c.toUpperCase());
}

function inferType(values: unknown[]): ColumnType {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length === 0) return "string";
  if (present.every((v) => typeof v === "number")) return "number";
  if (present.every((v) => typeof v === "boolean")) return "boolean";
  if (present.every((v) => typeof v === "string" && (DATE_RE.test(v) || MONTH_RE.test(v)))) return "date";
  return "string";
}

function inferFormat(
  name: string,
  type: ColumnType,
  values: unknown[],
  model: SemanticModel,
): ColumnFormat | undefined {
  const upper = name.toUpperCase();
  const metric = model.data.metrics.find(
    (m) => upper === m.name.toUpperCase() || upper.endsWith(`_${m.name.toUpperCase()}`),
  );
  if (metric?.format) return metric.format;
  const col = model.findColumnByName(upper);
  if (col?.format) return col.format;
  if (type === "date")
    return values.some((v) => typeof v === "string" && MONTH_RE.test(v)) ? "month" : "date";
  if (type !== "number") return undefined;
  // Years, months and IDs are labels, not quantities: no thousands separator ("2024", not "2,024").
  if (/(^|_)(YEAR|YR|MONTH|QUARTER|QTR|WEEK|ID|CODE|KEY)$/.test(upper)) return undefined;
  if (/(PCT|PERCENT|RATE|SHARE|RATIO|MARGIN_PCT)/.test(upper)) return "percent";
  if (
    /(REVENUE|SALES|AMOUNT|VALUE|MARGIN|PROFIT|COST|PRICE|RECEIVABLE|COLLECTED|SPEND|AOV|TOTAL_USD)/.test(
      upper,
    )
  )
    return "currency";
  if (/(COUNT|NUM_|NUMBER|ORDERS|UNITS|QTY|QUANTITY|CUSTOMERS|SHIPMENTS|INVOICES|DAYS?$)/.test(upper))
    return values.every((v) => typeof v !== "number" || Number.isInteger(v)) ? "integer" : "decimal";
  return values.every((v) => typeof v !== "number" || Number.isInteger(v)) ? "integer" : "decimal";
}

export function describeColumns(
  columns: string[],
  rows: Record<string, unknown>[],
  model: SemanticModel,
): ColumnMeta[] {
  return columns.map((name) => {
    const values = rows.slice(0, 200).map((r) => r[name]);
    const type = inferType(values);
    const known = model.findColumnByName(name);
    return {
      name,
      label: known?.label ?? humanize(name),
      type,
      format: inferFormat(name, type, values, model),
    };
  });
}

/** Build the report definition from the model's proposal, filling sensible defaults. */
export function buildReportDefinition(
  question: string,
  columns: ColumnMeta[],
  proposal: SubmitAnswerArgs["report"],
): ReportDefinition {
  const byUpper = new Map(columns.map((c) => [c.name.toUpperCase(), c.name]));
  const fix = (k: string) => byUpper.get(k.toUpperCase()) ?? k;

  let chart = proposal?.chart
    ? {
        ...proposal.chart,
        x: fix(proposal.chart.x),
        y: proposal.chart.y.map(fix),
        series: proposal.chart.series ? fix(proposal.chart.series) : undefined,
      }
    : undefined;
  if (!chart) {
    const dims = columns.filter((c) => c.type !== "number");
    const measures = columns.filter((c) => c.type === "number" && !/_ID$/i.test(c.name));
    const dim = dims[0];
    if (dim && measures.length > 0) {
      chart = {
        type: dim.type === "date" ? "line" : "bar",
        x: dim.name,
        y: [measures[0]!.name],
        series: undefined,
      };
    }
  }

  return {
    title: proposal?.title ?? question.replace(/\?$/, ""),
    description: proposal?.description,
    columns: columns.map((c) => ({ key: c.name, label: c.label, format: c.format, visible: true })),
    sort: proposal?.sort?.map((s) => ({ key: fix(s.key), direction: s.direction })),
    chart,
    exportFormats: ["xlsx", "csv", "pdf"],
  };
}
