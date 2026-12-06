import { useState } from "react";
import type { AgentResponse, ChartType, ReportDefinition } from "@asksafe/core/contracts";
import { ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { Button, Field, Modal, cx, inputClass } from "./ui";

const CHARTS: { value: ChartType; label: string }[] = [
  { value: "bar", label: "Bar" },
  { value: "line", label: "Line" },
  { value: "area", label: "Area" },
  { value: "pie", label: "Pie" },
  { value: "table", label: "No chart" },
];

export function ReportBuilder({
  response,
  report,
  original,
  onSave,
  onClose,
}: {
  response: AgentResponse;
  report: ReportDefinition;
  original: ReportDefinition;
  onSave: (r: ReportDefinition) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<ReportDefinition>(() => structuredClone(report));
  const numeric = response.columns.filter((c) => c.type === "number");
  const set = (patch: Partial<ReportDefinition>) => setDraft((d) => ({ ...d, ...patch }));
  const chart = draft.chart ?? {
    type: "table" as ChartType,
    x: response.columns[0]?.name ?? "",
    y: [numeric[0]?.name ?? ""],
  };
  const setChart = (patch: Partial<typeof chart>) => set({ chart: { ...chart, ...patch } });
  const sort = draft.sort?.[0];

  const move = (i: number, d: -1 | 1) => {
    const cols = [...draft.columns];
    const j = i + d;
    if (j < 0 || j >= cols.length) return;
    [cols[i], cols[j]] = [cols[j]!, cols[i]!];
    set({ columns: cols });
  };

  return (
    <Modal
      title="Customize report"
      wide
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={() => setDraft(structuredClone(original))}>
            <RotateCcw size={14} /> Reset
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => onSave(draft)} data-testid="save-report">
            Apply
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Title">
          <input
            aria-label="Report title"
            className={inputClass}
            value={draft.title}
            onChange={(e) => set({ title: e.target.value })}
          />
        </Field>
        <Field label="Description">
          <input
            aria-label="Report description"
            className={inputClass}
            value={draft.description ?? ""}
            onChange={(e) => set({ description: e.target.value || undefined })}
          />
        </Field>
      </div>

      <h3 className="mt-5 mb-2 text-sm font-semibold">Columns</h3>
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
        {draft.columns.map((c, i) => (
          <div key={c.key} className="flex items-center gap-2 px-3 py-1.5">
            <input
              type="checkbox"
              aria-label={`Show ${c.label}`}
              checked={c.visible !== false}
              onChange={(e) =>
                set({
                  columns: draft.columns.map((x) =>
                    x.key === c.key ? { ...x, visible: e.target.checked } : x,
                  ),
                })
              }
            />
            <input
              aria-label={`Label for ${c.key}`}
              className={cx(inputClass, "h-8 flex-1")}
              value={c.label}
              onChange={(e) =>
                set({
                  columns: draft.columns.map((x) => (x.key === c.key ? { ...x, label: e.target.value } : x)),
                })
              }
            />
            <span className="w-40 truncate text-xs text-slate-500" title={c.key}>
              {c.key}
            </span>
            <button
              aria-label="Move up"
              className="rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
              onClick={() => move(i, -1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              aria-label="Move down"
              className="rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
              onClick={() => move(i, 1)}
            >
              <ArrowDown size={14} />
            </button>
          </div>
        ))}
      </div>

      <div className="mt-5 grid grid-cols-2 gap-4">
        <Field label="Sort by">
          <div className="flex gap-2">
            <select
              aria-label="Sort column"
              className={inputClass}
              value={sort?.key ?? ""}
              onChange={(e) =>
                set({
                  sort: e.target.value
                    ? [{ key: e.target.value, direction: sort?.direction ?? "desc" }]
                    : undefined,
                })
              }
            >
              <option value="">As returned</option>
              {response.columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Sort direction"
              className={cx(inputClass, "w-36")}
              disabled={!sort}
              value={sort?.direction ?? "desc"}
              onChange={(e) =>
                sort && set({ sort: [{ key: sort.key, direction: e.target.value as "asc" | "desc" }] })
              }
            >
              <option value="desc">Descending</option>
              <option value="asc">Ascending</option>
            </select>
          </div>
        </Field>
        <Field label="Chart">
          <select
            aria-label="Chart type"
            className={inputClass}
            value={chart.type}
            onChange={(e) => setChart({ type: e.target.value as ChartType })}
          >
            {CHARTS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
        {chart.type !== "table" && (
          <>
            <Field label={chart.type === "pie" ? "Slices" : "X axis"}>
              <select
                aria-label="Chart X axis"
                className={inputClass}
                value={chart.x}
                onChange={(e) => setChart({ x: e.target.value })}
              >
                {response.columns.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={chart.type === "pie" ? "Value" : "Values"}>
              <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1">
                {numeric.map((c) => (
                  <label key={c.name} className="flex items-center gap-1.5 text-sm">
                    <input
                      type={chart.type === "pie" ? "radio" : "checkbox"}
                      name="chart-y"
                      checked={chart.y.includes(c.name)}
                      onChange={(e) => {
                        if (chart.type === "pie") return setChart({ y: [c.name] });
                        const y = e.target.checked
                          ? [...chart.y, c.name]
                          : chart.y.filter((v) => v !== c.name);
                        if (y.length) setChart({ y });
                      }}
                    />
                    {c.label}
                  </label>
                ))}
                {numeric.length === 0 && <span className="text-xs text-slate-500">No numeric columns</span>}
              </div>
            </Field>
          </>
        )}
      </div>
    </Modal>
  );
}
