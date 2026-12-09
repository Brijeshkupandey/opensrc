/**
 * Live BigQuery checks. Set BIGQUERY_TEST_URL=bigquery://PROJECT/DATASET (a BigQuery sandbox works) and sign in
 * with `gcloud auth application-default login` or GOOGLE_APPLICATION_CREDENTIALS; without it these skip.
 */
import { describe, expect, it } from "vitest";
import { BigQueryDataSource } from "../src/index.js";

const URL_ = process.env.BIGQUERY_TEST_URL;

describe.skipIf(!URL_)("BigQuery (live)", () => {
  it("connects, runs a SELECT and reads the catalogue", async () => {
    const ds = await BigQueryDataSource.connect({ url: URL_! });
    const r = await ds.execute("SELECT 1 AS ONE, DATE '2026-10-01' AS D", { maxRows: 10, timeoutMs: 30_000 });
    expect(r.rows).toEqual([{ ONE: 1, D: "2026-10-01" }]);
    expect(Array.isArray(await ds.listTables())).toBe(true);
    expect((await ds.compile("SELECT NOPE_COLUMN FROM UNNEST([1]) AS x")).ok).toBe(false);
  });

  it("refuses a query that would scan more than the byte cap, before running it", async () => {
    const tiny = new URL(URL_!);
    tiny.searchParams.set("maximumBytesBilled", "1000");
    const ds = await BigQueryDataSource.connect({ url: tiny.toString() });
    await expect(
      ds.execute("SELECT word FROM `bigquery-public-data.samples.shakespeare`", {
        maxRows: 5,
        timeoutMs: 30_000,
      }),
    ).rejects.toThrow(/above the 1000 B limit/);
  });
});
