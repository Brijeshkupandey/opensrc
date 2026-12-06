import type { ColumnFormat } from "@asksafe/core/contracts";

export function formatValue(v: unknown, format?: ColumnFormat): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "number") return String(v);
  switch (format) {
    case "currency":
      // Finance data is multi-currency: amounts carry no symbol; the currency is in its own column or the label.
      return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "percent":
      return `${(v * 100).toFixed(1)}%`;
    case "integer":
      return Math.round(v).toLocaleString("en-US");
    case "decimal":
      return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    default:
      return Number.isInteger(v)
        ? v.toLocaleString("en-US")
        : v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
}

/** Short form for chart axes: 4.2M, 12.5%, 1.2K */
export function formatCompact(v: number, format?: ColumnFormat): string {
  if (format === "percent") return `${(v * 100).toFixed(0)}%`;
  const s = Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
  return s;
}

export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

/** Group label for the sidebar: Today, Yesterday, Previous 7 days, Older */
export function dayGroup(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= start) return "Today";
  if (t >= start - 86_400_000) return "Yesterday";
  if (t >= start - 7 * 86_400_000) return "Previous 7 days";
  return "Older";
}
