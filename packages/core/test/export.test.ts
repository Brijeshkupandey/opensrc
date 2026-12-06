import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { fileNameFor, toCsv, toHtml, toXlsx, type ExportInput } from "../src/report/export.js";
import { relativeTime } from "../src/format.js";

const input: ExportInput = {
  question: "Revenue by region this year",
  summary: 'East leads with $49.2M; "West" is close.',
  columns: [
    { name: "REGION_NAME", label: "Region", type: "string" },
    { name: "REVENUE", label: "Revenue", type: "number", format: "currency" },
    { name: "SHARE", label: "Share", type: "number", format: "percent" },
  ],
  rows: [
    { REGION_NAME: "West", REVENUE: 48175190.26, SHARE: 0.226 },
    { REGION_NAME: "East, Inc", REVENUE: 49173891.35, SHARE: 0.231 },
    { REGION_NAME: "=cmd()", REVENUE: 1, SHARE: 0 },
  ],
  reportDefinition: {
    title: "Revenue by region (YTD)",
    columns: [
      { key: "REGION_NAME", label: "Region", visible: true },
      { key: "REVENUE", label: "Revenue", format: "currency", visible: true },
      { key: "SHARE", label: "Share", format: "percent", visible: false },
    ],
    sort: [{ key: "REVENUE", direction: "desc" }],
    chart: { type: "bar", x: "REGION_NAME", y: ["REVENUE"] },
    exportFormats: ["xlsx", "csv", "pdf"],
  },
  sql: "SELECT 1",
  assumptions: ["This year = 2026-01-01 to 2026-10-22"],
  definitionsUsed: [{ term: "Revenue", definition: "Net sales." }],
  generatedAt: new Date("2026-10-22T10:00:00Z"),
};

describe("report exports", () => {
  it("CSV: visible columns, labels, report sort, quoting and formula-injection protection", () => {
    const csv = toCsv(input);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines[0]).toBe("Region,Revenue");
    expect(lines[1]).toBe('"East, Inc",49173891.35');
    expect(lines[3]).toBe('"=cmd()",1');
  });

  it("Excel: title, header, number formats and About sheet", async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await toXlsx(input)) as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Report")!;
    expect(ws.getCell("A1").value).toBe("Revenue by region (YTD)");
    expect(ws.getRow(4).values).toEqual([undefined, "Region", "Revenue"]);
    expect(ws.getCell("A5").value).toBe("East, Inc");
    expect(ws.getCell("B5").numFmt).toContain("#,##0.00");
    const about = wb.getWorksheet("About")!;
    expect(about.getCell("A1").value).toBe("Question");
    expect(JSON.stringify(about.getSheetValues())).toContain("SELECT 1");
  });

  it("HTML: printable report with chart and escaped content", () => {
    const html = toHtml(input);
    expect(html).toContain("<svg");
    expect(html).toContain("49,173,891.35");
    expect(html).not.toContain("$49,173,891.35");
    expect(html).toContain("&quot;West&quot;");
    expect(html).not.toContain("<th>Share</th>");
  });

  it("HTML: pie charts draw slices with a percentage legend", () => {
    const rd = input.reportDefinition!;
    const html = toHtml({
      ...input,
      reportDefinition: { ...rd, chart: { type: "pie", x: "REGION_NAME", y: ["REVENUE"] } },
    });
    expect(html.match(/<path d="M/g)?.length).toBe(3);
    expect(html).toMatch(/East, Inc — 50\.\d%/);
  });

  it("builds safe file names", () => {
    expect(fileNameFor(input, "xlsx")).toBe("Revenue-by-region-YTD.xlsx");
    expect(fileNameFor({ ...input, reportDefinition: undefined, question: "../../etc/passwd?" }, "csv")).toBe(
      "etcpasswd.csv",
    );
  });

  it("relative times for the history list", () => {
    const now = Date.parse("2026-10-22T12:00:00Z");
    expect(relativeTime("2026-10-22T11:59:30Z", now)).toBe("just now");
    expect(relativeTime("2026-10-22T10:00:00Z", now)).toBe("2 h ago");
    expect(relativeTime("2026-10-01T10:00:00Z", now)).toBe("2026-10-01");
  });
});
