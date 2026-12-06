import { useMemo, useState } from "react";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import type { ColumnMeta } from "@asksafe/core/contracts";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatValue } from "../lib/format";
import { cx } from "./ui";

type Row = Record<string, unknown>;

export function DataTable({
  columns,
  rows,
  maxHeight = 380,
}: {
  columns: ColumnMeta[];
  rows: Row[];
  maxHeight?: number;
}) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const defs = useMemo<ColumnDef<Row>[]>(
    () =>
      columns.map((c) => ({
        id: c.name,
        accessorFn: (r) => r[c.name],
        header: c.label,
        cell: (info) => formatValue(info.getValue(), c.format),
        sortingFn: c.type === "number" ? "basic" : "alphanumeric",
        meta: c,
      })),
    [columns],
  );
  const table = useReactTable({
    data: rows,
    columns: defs,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  if (!columns.length) return <p className="text-sm text-slate-500">No columns to show.</p>;

  return (
    <div
      className="scroll-thin overflow-auto rounded-lg border border-slate-200 dark:border-slate-800"
      style={{ maxHeight }}
    >
      <table className="w-full border-collapse text-sm" data-testid="result-table">
        <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800">
          {table.getHeaderGroups().map((hg) => (
            <tr key={hg.id}>
              {hg.headers.map((h) => {
                const meta = h.column.columnDef.meta as ColumnMeta;
                const dir = h.column.getIsSorted();
                return (
                  <th
                    key={h.id}
                    className={cx(
                      "cursor-pointer px-3 py-2 font-semibold whitespace-nowrap text-slate-700 select-none dark:text-slate-200",
                      meta.type === "number" ? "text-right" : "text-left",
                    )}
                    onClick={h.column.getToggleSortingHandler()}
                    aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}
                  >
                    <span className="inline-flex items-center gap-1">
                      {flexRender(h.column.columnDef.header, h.getContext())}
                      {dir === "asc" && <ArrowUp size={12} />}
                      {dir === "desc" && <ArrowDown size={12} />}
                    </span>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((r) => (
            <tr
              key={r.id}
              className="border-t border-slate-100 even:bg-slate-50/60 dark:border-slate-800 dark:even:bg-slate-900/60"
            >
              {r.getVisibleCells().map((cell) => {
                const meta = cell.column.columnDef.meta as ColumnMeta;
                return (
                  <td
                    key={cell.id}
                    className={cx(
                      "px-3 py-1.5 whitespace-nowrap",
                      meta.type === "number" && "text-right tabular-nums",
                    )}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
