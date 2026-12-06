/**
 * What the AI model is allowed to see of a query result, by privacy mode (see policy.ts).
 * The user always sees the full result in the app; only the copy sent to the AI model is reduced.
 */
import type { PrivacyMode } from "../policy.js";
import type { QueryResult } from "../datasource/types.js";

export interface ColumnStats {
  column: string;
  type: "number" | "text" | "empty";
  nonNull: number;
  total?: number;
  min?: number | string;
  max?: number | string;
  average?: number;
  distinct?: number;
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

export function columnStats(result: Pick<QueryResult, "columns" | "rows">): ColumnStats[] {
  return result.columns.map((column) => {
    const values = result.rows.map((r) => r[column]).filter((v) => v !== null && v !== undefined);
    if (values.length === 0) return { column, type: "empty", nonNull: 0 };
    if (values.every((v) => typeof v === "number")) {
      const nums = values as number[];
      const total = nums.reduce((a, b) => a + b, 0);
      return {
        column,
        type: "number",
        nonNull: nums.length,
        total: round(total),
        min: round(Math.min(...nums)),
        max: round(Math.max(...nums)),
        average: round(total / nums.length),
      };
    }
    const texts = values.map(String);
    const sorted = [...texts].sort();
    const looksLikeDate = texts.every((t) => /^\d{4}-\d{2}(-\d{2})?/.test(t));
    return {
      column,
      type: "text",
      nonNull: texts.length,
      distinct: new Set(texts).size,
      // Ranges are only shown for dates / periods, never for names or identifiers.
      ...(looksLikeDate ? { min: sorted[0], max: sorted.at(-1) } : {}),
    };
  });
}

/** The part of a successful result that may be sent to the model. */
export function resultForModel(
  result: QueryResult,
  mode: PrivacyMode,
  maxRows: number,
): Record<string, unknown> {
  const base = { columns: result.columns, rowCount: result.rowCount, truncated: result.truncated };
  if (mode === "full") {
    return {
      ...base,
      rows: result.rows.slice(0, maxRows),
      note:
        result.rowCount > maxRows
          ? `Showing first ${maxRows} of ${result.rowCount} rows. The user will see all rows.`
          : result.rowCount === 0
            ? "The query returned no rows. Check filters and dates before concluding there is no data."
            : undefined,
    };
  }
  if (mode === "summary") {
    return {
      ...base,
      columnStats: columnStats(result),
      note:
        "Privacy mode 'summary': you see column statistics, not rows. The user sees the full table. " +
        "Write the summary from these statistics only (totals, ranges, counts); do not name individual records." +
        (result.rowCount === 0 ? " The query returned no rows." : ""),
    };
  }
  return {
    ...base,
    note:
      "Privacy mode 'metadata': you see only the columns and row count. The user sees the full table. " +
      "Describe what the table contains and how many rows; do not state any values." +
      (result.rowCount === 0 ? " The query returned no rows." : ""),
  };
}
