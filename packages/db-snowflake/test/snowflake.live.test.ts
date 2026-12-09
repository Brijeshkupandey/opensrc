/**
 * Live Snowflake checks. Set SNOWFLAKE_TEST_URL=snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA?warehouse=WH
 * (a free trial account works); without it these skip.
 */
import { describe, expect, it } from "vitest";
import { SnowflakeDataSource } from "../src/index.js";

const URL_ = process.env.SNOWFLAKE_TEST_URL;

describe.skipIf(!URL_)("Snowflake (live)", () => {
  it("connects, runs a SELECT, stops slow queries and reads the catalogue", async () => {
    const ds = await SnowflakeDataSource.connect({ url: URL_! });
    try {
      const r = await ds.execute("SELECT 1 AS ONE, '2026-10-01'::DATE AS D", {
        maxRows: 10,
        timeoutMs: 30_000,
      });
      expect(r.rows).toEqual([{ ONE: 1, D: "2026-10-01" }]);
      await expect(
        ds.execute("SELECT SYSTEM$WAIT(10)", { maxRows: 1, timeoutMs: 1000 }),
      ).rejects.toMatchObject({
        code: "QUERY_TIMEOUT",
      });
      expect(Array.isArray(await ds.listTables())).toBe(true);
      expect((await ds.compile("SELECT NOPE_COLUMN FROM (SELECT 1 AS A)")).ok).toBe(false);
    } finally {
      await ds.close();
    }
  });
});
