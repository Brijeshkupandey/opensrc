import { afterAll, describe, expect, it } from "vitest";
import { DataSourceError } from "../src/datasource/index.js";
import { QueryJobManager } from "../src/jobs/job-manager.js";
import { testDataSource } from "./helpers.js";

const ds = testDataSource();
afterAll(() => ds.close());

const INFINITE = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c";

describe("SqliteDataSource", () => {
  it("lists and describes tables with keys", async () => {
    expect(await ds.listTables()).toContain("SALES_ORDERS");
    const t = await ds.describeTable("sales_orders");
    expect(t?.name).toBe("SALES_ORDERS");
    expect(t?.columns.find((c) => c.name === "ORDER_ID")?.isPrimaryKey).toBe(true);
    expect(t?.foreignKeys.map((f) => f.toTable)).toEqual(expect.arrayContaining(["CUSTOMERS", "SALES_REPS"]));
    expect(await ds.describeTable("NOPE")).toBeUndefined();
  });

  it("returns sample values for categorical columns", async () => {
    expect(await ds.sampleValues("CUSTOMERS", "SEGMENT", 10)).toEqual(["Enterprise", "Mid-Market", "SMB"]);
  });

  it("compiles without executing and reports errors", async () => {
    expect(await ds.compile("SELECT REGION_NAME FROM REGIONS")).toEqual({ ok: true });
    const bad = await ds.compile("SELECT NOPE FROM REGIONS");
    expect(bad.ok).toBe(false);
  });

  it("executes with a row limit and reports truncation", async () => {
    const r = await ds.execute("SELECT CUSTOMER_ID FROM CUSTOMERS ORDER BY CUSTOMER_ID", {
      maxRows: 5,
      timeoutMs: 5000,
    });
    expect(r.rowCount).toBe(5);
    expect(r.truncated).toBe(true);
    expect(r.columns).toEqual(["CUSTOMER_ID"]);
    const all = await ds.execute("SELECT REGION_ID FROM REGIONS", { maxRows: 5, timeoutMs: 5000 });
    expect(all.truncated).toBe(false);
  });

  it("is read-only even if a write slips through", async () => {
    await expect(ds.execute("DELETE FROM REGIONS", { maxRows: 5, timeoutMs: 5000 })).rejects.toThrow(
      /readonly/i,
    );
  });

  it("stops runaway queries at the timeout", async () => {
    const started = Date.now();
    await expect(ds.execute(INFINITE, { maxRows: 5, timeoutMs: 400 })).rejects.toMatchObject({
      code: "QUERY_TIMEOUT",
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("cancels on abort", async () => {
    const ac = new AbortController();
    const p = ds.execute(INFINITE, { maxRows: 5, timeoutMs: 10_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    await expect(p).rejects.toBeInstanceOf(DataSourceError);
    await expect(p).rejects.toMatchObject({ code: "QUERY_CANCELLED" });
  });
});

describe("QueryJobManager", () => {
  it("runs jobs asynchronously with status and results", async () => {
    const jobs = new QueryJobManager(ds, { maxRows: 100, timeoutMs: 5000 });
    const job = jobs.submit("SELECT COUNT(*) AS N FROM SALES_ORDERS");
    expect(job.status).toBe("RUNNING");
    await jobs.wait(job.id, 5000);
    expect(job.status).toBe("SUCCEEDED");
    expect(jobs.info(job)).toMatchObject({ status: "SUCCEEDED", rowCount: 1 });
  });

  it("cancels running jobs and reports timeouts", async () => {
    const jobs = new QueryJobManager(ds, { maxRows: 100, timeoutMs: 300 });
    const slow = jobs.submit(INFINITE);
    await jobs.wait(slow.id, 3000);
    expect(slow.status).toBe("TIMED_OUT");

    const jobs2 = new QueryJobManager(ds, { maxRows: 100, timeoutMs: 10_000 });
    const c = jobs2.submit(INFINITE);
    const waited = await jobs2.wait(c.id, 100);
    expect(waited?.status).toBe("RUNNING");
    jobs2.cancel(c.id);
    await jobs2.wait(c.id, 3000);
    expect(c.status).toBe("CANCELLED");
  });

  it("marks invalid SQL as failed", async () => {
    const jobs = new QueryJobManager(ds, { maxRows: 100, timeoutMs: 5000 });
    const j = jobs.submit("SELECT NOPE FROM REGIONS");
    await jobs.wait(j.id, 5000);
    expect(j.status).toBe("FAILED");
    expect(j.error?.code).toBe("SQL_INVALID");
  });
});
