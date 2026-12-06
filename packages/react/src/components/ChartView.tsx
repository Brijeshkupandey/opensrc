import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import type { ColumnMeta, ReportDefinition } from "@asksafe/core/contracts";
import { formatCompact, formatValue } from "../lib/format";
import { useProduct } from "../lib/context";

echarts.use([BarChart, LineChart, PieChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer]);

const PALETTE = ["#0d9488", "#d97706", "#7c3aed", "#db2777", "#2563eb", "#059669", "#64748b", "#ea580c"];

type Row = Record<string, unknown>;

export function chartOption(
  chart: NonNullable<ReportDefinition["chart"]>,
  columns: ColumnMeta[],
  rows: Row[],
  dark: boolean,
  primary = PALETTE[0]!,
): echarts.EChartsCoreOption {
  const PALETTE_ = [primary, ...PALETTE.slice(1)];
  const col = (k: string) => columns.find((c) => c.name === k);
  const text = dark ? "#cbd5e1" : "#334155";
  const grid = dark ? "#1e293b" : "#e2e8f0";
  const data = rows.slice(0, 200);
  const yFormat = col(chart.y[0] ?? "")?.format;

  if (chart.type === "pie") {
    const y = chart.y[0]!;
    return {
      color: PALETTE_,
      tooltip: { trigger: "item", valueFormatter: (v: number) => formatValue(v, yFormat) },
      legend: { bottom: 0, textStyle: { color: text }, type: "scroll" },
      series: [
        {
          type: "pie",
          radius: ["40%", "70%"],
          top: 0,
          bottom: 30,
          label: { color: text },
          data: data.map((r) => ({ name: String(r[chart.x] ?? ""), value: Number(r[y] ?? 0) })),
        },
      ],
    };
  }

  return {
    color: PALETTE_,
    tooltip: { trigger: "axis", valueFormatter: (v: number) => formatValue(v, yFormat) },
    legend: chart.y.length > 1 ? { bottom: 0, textStyle: { color: text } } : undefined,
    grid: { left: 12, right: 16, top: 16, bottom: chart.y.length > 1 ? 40 : 12, containLabel: true },
    xAxis: {
      type: "category",
      data: data.map((r) => String(r[chart.x] ?? "")),
      axisLabel: { color: text, rotate: data.length > 8 ? 35 : 0, hideOverlap: true },
      axisLine: { lineStyle: { color: grid } },
    },
    yAxis: {
      type: "value",
      axisLabel: { color: text, formatter: (v: number) => formatCompact(v, yFormat) },
      splitLine: { lineStyle: { color: grid } },
    },
    series: chart.y.map((y) => ({
      name: col(y)?.label ?? y,
      type: chart.type === "bar" ? "bar" : "line",
      areaStyle: chart.type === "area" ? { opacity: 0.15 } : undefined,
      smooth: chart.type !== "bar",
      barMaxWidth: 48,
      data: data.map((r) => (typeof r[y] === "number" ? r[y] : Number(r[y] ?? 0))),
    })),
  };
}

export function ChartView({
  report,
  columns,
  rows,
}: {
  report: ReportDefinition;
  columns: ColumnMeta[];
  rows: Row[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chart = report.chart;
  const primary = useProduct().brand[600];

  useEffect(() => {
    if (!ref.current || !chart || chart.type === "table") return;
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const inst = echarts.init(ref.current, undefined, { renderer: "svg" });
    inst.setOption(chartOption(chart, columns, rows, dark, primary));
    const ro = new ResizeObserver(() => inst.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      inst.dispose();
    };
  }, [chart, columns, rows, primary]);

  if (!chart || chart.type === "table") {
    return (
      <p className="py-8 text-center text-sm text-slate-500">
        No chart for this report. Choose one in “Customize report”.
      </p>
    );
  }
  return (
    <div
      ref={ref}
      className="h-80 w-full"
      data-testid="result-chart"
      role="img"
      aria-label={`${report.title} chart`}
    />
  );
}
