import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SemanticModel, validateModelAgainstDatabase } from "../src/semantic/model.js";
import { computePeriods, fillTemplate, periodVariables } from "../src/skill/periods.js";
import { buildSystemPrompt } from "../src/skill/system-prompt.js";
import { MODEL_PATH, TODAY, testDataSource, testModel } from "./helpers.js";

describe("SemanticModel", () => {
  const model = testModel();

  it("loads and exposes tables, metrics and sensitive columns", () => {
    expect(model.tables).toContain("SALES_ORDERS");
    expect(model.metric("revenue")?.required_filters).toContain("SALES_ORDERS.STATUS <> 'CANCELLED'");
    expect([...(model.sensitiveColumns().get("CUSTOMERS") ?? [])]).toEqual([
      "CONTACT_EMAIL",
      "CONTACT_PHONE",
    ]);
  });

  it("matches the database schema", async () => {
    const ds = testDataSource();
    expect(await validateModelAgainstDatabase(model, ds)).toEqual([]);
    await ds.close();
  });

  it.each([
    ["What were our sales last month?", "metric", "revenue"],
    ["customers whose orders were delayed", "filter", "delayed_order"],
    ["on time delivery by carrier", "metric", "on_time_delivery_rate"],
    ["how much is overdue", "metric", "overdue_receivables"],
    ["profit by category", "metric", "gross_margin"],
  ])("search %j finds %s %s", (q, kind, name) => {
    const hits = model.search(q, 6);
    expect(hits.some((h) => h.kind === kind && h.name === name)).toBe(true);
  });

  it("never returns sensitive columns from search", () => {
    expect(
      model
        .search("customer email phone contact")
        .some((h) => h.kind === "column" && /EMAIL|PHONE/.test(h.name)),
    ).toBe(false);
  });

  it("resolves dialect-specific expressions and {{today}}", () => {
    const oracle = SemanticModel.load(MODEL_PATH, "oracle", TODAY);
    const sqliteHit = model.search("delayed order").find((h) => h.name === "delayed_order");
    const oracleHit = oracle.search("delayed order").find((h) => h.name === "delayed_order");
    expect(sqliteHit && "expression" in sqliteHit && sqliteHit.expression).toContain(`< '${TODAY}'`);
    expect(oracleHit && "expression" in oracleHit && oracleHit.expression).toContain(`< DATE '${TODAY}'`);
  });

  it("rejects inconsistent models", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sem-"));
    const file = path.join(dir, "bad.yaml");
    writeFileSync(
      file,
      "name: x\nentities:\n  - table: A\n    label: A\n    columns: [{ name: ID, label: Id }]\nrelationships:\n  - { from: A.ID, to: B.ID }\n",
    );
    expect(() => SemanticModel.load(file, "sqlite", TODAY)).toThrow(/unknown table/);
  });
});

describe("periods", () => {
  it("computes calendar periods", () => {
    const p = Object.fromEntries(computePeriods("2026-10-22").map((x) => [x.name, x]));
    expect(p["last month"]).toMatchObject({ start: "2026-09-01", end: "2026-09-30" });
    expect(p["last quarter"]).toMatchObject({ start: "2026-07-01", end: "2026-09-30" });
    expect(p["this year (year to date)"]).toMatchObject({ start: "2026-01-01", end: "2026-10-22" });
  });

  it("handles year boundaries and leap years", () => {
    const v = periodVariables("2026-01-10");
    expect(v.last_month_start).toBe("2025-12-01");
    expect(v.last_quarter_start).toBe("2025-10-01");
    expect(v.q2_start).toBe("2025-07-01");
    expect(periodVariables("2024-02-29").last_year_same_day).toBe("2023-02-28");
  });

  it("fills templates and rejects unknown variables", () => {
    expect(fillTemplate("from {{ytd_start}}", periodVariables(TODAY))).toBe("from 2026-01-01");
    expect(() => fillTemplate("{{nope}}", {})).toThrow();
  });

  it("puts dates, dialect rules and the workflow in the system prompt", () => {
    const prompt = buildSystemPrompt(testModel(), { today: TODAY, maxRows: 1000, maxSqlAttempts: 3 });
    expect(prompt).toContain("Today is 2026-10-22");
    expect(prompt).toContain("last month: 2026-09-01 to 2026-09-30");
    expect(prompt).toContain("SQL dialect: SQLite");
    expect(prompt).toContain("submit_answer");
  });
});

describe("result column formats", () => {
  it("shows years and IDs without thousands separators", async () => {
    const { describeColumns } = await import("../src/result/shape.js");
    const cols = describeColumns(
      ["HIRE_YEAR", "REGION_ID", "ORDER_COUNT"],
      [{ HIRE_YEAR: 2024, REGION_ID: 1001, ORDER_COUNT: 1200 }],
      testModel(),
    );
    expect(cols.map((c) => c.format)).toEqual([undefined, undefined, "integer"]);
  });

  it("has prompt rules for every dialect", () => {
    for (const d of ["sqlite", "postgres", "oracle", "mysql", "sqlserver", "snowflake", "bigquery"] as const)
      expect(
        buildSystemPrompt(SemanticModel.load(MODEL_PATH, d, TODAY), {
          today: TODAY,
          maxRows: 10,
          maxSqlAttempts: 3,
        }),
      ).toContain("SQL dialect");
  });
});
