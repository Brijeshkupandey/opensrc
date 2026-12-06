import { useMemo, useState } from "react";
import type { AgentResponse, ReportDefinition } from "@asksafe/core/contracts";
import {
  AlertTriangle,
  BarChart3,
  Ban,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  HelpCircle,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import { useClient } from "../lib/context";
import { applyReport, defaultReport, loadReport, storeReport } from "../lib/report";
import type { DownloadFormat } from "../lib/client";
import { ChartView } from "./ChartView";
import { DataTable } from "./DataTable";
import { ReportBuilder } from "./ReportBuilder";
import { Button, cx } from "./ui";

type Tab = "table" | "chart" | "sql";

export function AnswerCard({
  response,
  seq,
  showSql = true,
  exportFormats = ["xlsx", "csv", "html"],
}: {
  response: AgentResponse;
  seq: number;
  showSql?: boolean;
  exportFormats?: string[];
}) {
  const client = useClient();
  const original = useMemo(() => defaultReport(response), [response]);
  const [report, setReport] = useState<ReportDefinition>(
    () => loadReport(response.sessionId, seq) ?? original,
  );
  const hasChart = !!report.chart && report.chart.type !== "table";
  const [tab, setTab] = useState<Tab>(hasChart && response.rowCount > 1 ? "chart" : "table");
  const [builder, setBuilder] = useState(false);
  const [menu, setMenu] = useState(false);
  const [allRows, setAllRows] = useState(response.truncated);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState<DownloadFormat>();
  const [copied, setCopied] = useState(false);
  const view = useMemo(() => applyReport(response, report), [response, report]);
  const answered = response.status === "answered";

  const download = async (format: DownloadFormat) => {
    setMenu(false);
    setBusy(format);
    setNotice(undefined);
    const res = await client.exportReport({ response, seq, report, format, allRows });
    setBusy(undefined);
    if (res.saved)
      setNotice({
        ok: true,
        text: `Downloaded ${res.fileName ?? "the report"}${res.rows !== undefined ? ` (${res.rows} rows)` : ""}`,
      });
    else if (res.error) setNotice({ ok: false, text: res.error });
  };

  return (
    <div
      className="rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900"
      data-testid="answer-card"
    >
      <div className="flex items-start gap-3 px-5 pt-4">
        <StatusIcon status={response.status} />
        <div className="min-w-0 flex-1">
          {answered && <h3 className="mb-1 font-semibold">{report.title}</h3>}
          <p className="leading-relaxed whitespace-pre-wrap" data-testid="answer-summary">
            {response.summary}
          </p>
        </div>
      </div>

      {answered && response.columns.length > 0 && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-1 border-b border-slate-200 px-4 dark:border-slate-800">
            <TabBtn active={tab === "table"} onClick={() => setTab("table")}>
              <Table2 size={14} /> Table
            </TabBtn>
            <TabBtn active={tab === "chart"} onClick={() => setTab("chart")}>
              <BarChart3 size={14} /> Chart
            </TabBtn>
            {response.sql && showSql && (
              <TabBtn active={tab === "sql"} onClick={() => setTab("sql")}>
                <Code2 size={14} /> SQL
              </TabBtn>
            )}
            <div className="ml-auto flex items-center gap-2 py-1.5">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setBuilder(true)}
                data-testid="customize-report"
              >
                <SlidersHorizontal size={13} /> Customize report
              </Button>
              {exportFormats.length > 0 && (
                <div className="relative">
                  <Button
                    size="sm"
                    onClick={() => setMenu((m) => !m)}
                    disabled={!!busy}
                    data-testid="download-menu"
                  >
                    <Download size={13} /> {busy ? "Saving…" : "Download"} <ChevronDown size={12} />
                  </Button>
                  {menu && (
                    <div
                      className="absolute right-0 z-20 mt-1 w-60 rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
                      onMouseLeave={() => setMenu(false)}
                    >
                      {exportFormats.includes("xlsx") && (
                        <MenuItem
                          onClick={() => download("xlsx")}
                          icon={<FileSpreadsheet size={14} />}
                          testId="download-xlsx"
                        >
                          Excel (.xlsx)
                        </MenuItem>
                      )}
                      {exportFormats.includes("csv") && (
                        <MenuItem
                          onClick={() => download("csv")}
                          icon={<FileText size={14} />}
                          testId="download-csv"
                        >
                          CSV (.csv)
                        </MenuItem>
                      )}
                      {exportFormats.includes("html") && (
                        <MenuItem
                          onClick={() => download("html")}
                          icon={<FileText size={14} />}
                          testId="download-html"
                        >
                          Printable report (.html → Print to PDF)
                        </MenuItem>
                      )}
                      {response.sql && (
                        <label className="mt-1 flex items-center gap-2 border-t border-slate-100 px-2.5 pt-2 pb-1 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
                          <input
                            type="checkbox"
                            checked={allRows}
                            onChange={(e) => setAllRows(e.target.checked)}
                          />
                          Include all rows (re-run the query)
                        </label>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="px-5 py-4">
            {tab === "table" && <DataTable columns={view.columns} rows={view.rows} />}
            {tab === "chart" && <ChartView report={report} columns={response.columns} rows={view.rows} />}
            {tab === "sql" && (
              <div className="relative">
                <button
                  aria-label="Copy SQL"
                  className="absolute top-2 right-2 rounded p-1.5 text-slate-400 hover:bg-slate-700 hover:text-white"
                  onClick={() => {
                    void navigator.clipboard.writeText(response.sql ?? "");
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
                <pre
                  className="scroll-thin max-h-80 overflow-auto rounded-lg bg-slate-900 p-4 text-xs leading-relaxed text-slate-100"
                  data-testid="answer-sql"
                >
                  {response.sql}
                </pre>
              </div>
            )}
            <p className="mt-2 text-xs text-slate-500">
              {response.rowCount.toLocaleString()} row{response.rowCount === 1 ? "" : "s"}
              {response.truncated && " (limited — use “Include all rows” when downloading)"}
              {response.job && ` · ${(response.timings.totalMs / 1000).toFixed(1)}s`}
            </p>
          </div>
        </>
      )}

      {(response.assumptions.length > 0 || response.definitionsUsed.length > 0) && (
        <div className="space-y-1 border-t border-slate-100 px-5 py-3 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
          {response.assumptions.map((a) => (
            <div key={a}>• {a}</div>
          ))}
          {response.definitionsUsed.map((d) => (
            <div key={d.term}>
              <span className="font-medium text-slate-700 dark:text-slate-300">{d.term}:</span> {d.definition}
            </div>
          ))}
        </div>
      )}

      {notice && (
        <div
          className={cx(
            "flex items-center gap-2 border-t px-5 py-2 text-xs",
            notice.ok
              ? "border-emerald-100 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
              : "border-red-100 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200",
          )}
          data-testid="download-notice"
        >
          {notice.text}
        </div>
      )}

      {builder && (
        <ReportBuilder
          response={response}
          report={report}
          original={original}
          onClose={() => setBuilder(false)}
          onSave={(r) => {
            setReport(r);
            storeReport(response.sessionId, seq, r);
            setBuilder(false);
          }}
        />
      )}
    </div>
  );
}

function StatusIcon({ status }: { status: AgentResponse["status"] }) {
  const base = "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full";
  if (status === "answered")
    return <div className={cx(base, "bg-brand-600 text-xs font-bold text-white")}>AI</div>;
  if (status === "clarification_needed")
    return (
      <div className={cx(base, "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300")}>
        <HelpCircle size={15} />
      </div>
    );
  if (status === "refused")
    return (
      <div className={cx(base, "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300")}>
        <Ban size={15} />
      </div>
    );
  return (
    <div className={cx(base, "bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-300")}>
      <AlertTriangle size={15} />
    </div>
  );
}

function TabBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm",
        active
          ? "border-brand-600 font-medium text-brand-700 dark:text-white"
          : "border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200",
      )}
    >
      {children}
    </button>
  );
}

function MenuItem({
  onClick,
  icon,
  children,
  testId,
}: {
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <button
      onClick={onClick}
      data-testid={testId}
      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
    >
      {icon}
      {children}
    </button>
  );
}
