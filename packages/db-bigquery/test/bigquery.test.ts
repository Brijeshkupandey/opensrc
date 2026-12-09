/**
 * BigQuery adapter, offline: a fake client with the same shape as @google-cloud/bigquery checks the
 * dry-run gate (SELECT only, byte cap), job settings, row limits, value conversion, cancellation, timeouts,
 * the catalogue and parameters. Live tests run when BIGQUERY_TEST_URL is set (see bigquery.live.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
  BigQueryDataSource,
  normaliseValue,
  parseBigQueryUrl,
  type BqClient,
  type BqJob,
} from "../src/index.js";

interface Call {
  opts: Record<string, unknown>;
}

function fakeClient(o: {
  statementType?: string;
  bytes?: number;
  rows?: Record<string, unknown>[];
  delayMs?: number;
  fail?: Error;
}) {
  const calls: Call[] = [];
  let cancelled = 0;
  const client: BqClient = {
    async createQueryJob(opts) {
      calls.push({ opts });
      const job: BqJob = {
        metadata: opts.dryRun
          ? {
              statistics: {
                query: {
                  statementType: o.statementType ?? "SELECT",
                  totalBytesProcessed: String(o.bytes ?? 1000),
                },
              },
            }
          : undefined,
        async getQueryResults({ maxResults }) {
          if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
          if (o.fail) throw o.fail;
          const rows = o.rows ?? [];
          return [
            rows.slice(0, maxResults),
            null,
            {
              schema: { fields: Object.keys(rows[0] ?? {}).map((name) => ({ name })) },
              totalRows: String(rows.length),
            },
          ];
        },
        async cancel() {
          cancelled++;
        },
      };
      return [job];
    },
    dataset: () => ({
      async getMetadata() {
        return [{}];
      },
      async getTables() {
        return [[{ id: "SALES_ORDERS" }, { id: "Customers" }]];
      },
      table: (id: string) => ({
        async getMetadata() {
          return [
            {
              schema: {
                fields: [
                  { name: "ORDER_ID", type: "INTEGER", mode: "REQUIRED" },
                  { name: "CUSTOMER_ID", type: "INTEGER" },
                  { name: "ORDER_DATE", type: "DATE" },
                ],
              },
              tableConstraints:
                id === "SALES_ORDERS"
                  ? {
                      primaryKey: { columns: ["ORDER_ID"] },
                      foreignKeys: [
                        {
                          referencedTable: { tableId: "Customers" },
                          columnReferences: [
                            { referencingColumn: "CUSTOMER_ID", referencedColumn: "CUSTOMER_ID" },
                          ],
                        },
                      ],
                    }
                  : undefined,
            },
          ];
        },
      }),
    }),
  };
  return { client, calls, cancelled: () => cancelled };
}

const settings = parseBigQueryUrl("bigquery://my-project-1/sales?location=EU&maximumBytesBilled=5000");
const opts = { maxRows: 2, timeoutMs: 5000 };

describe("parseBigQueryUrl", () => {
  it("reads project, dataset, location and the byte cap", () => {
    expect(settings).toEqual({
      projectId: "my-project-1",
      datasetId: "sales",
      location: "EU",
      keyFilename: undefined,
      maximumBytesBilled: 5000,
    });
    expect(parseBigQueryUrl("bigquery://my-project-1/sales").maximumBytesBilled).toBe(10_000_000_000);
    expect(parseBigQueryUrl("bigquery://my-project-1/sales", "other").datasetId).toBe("other");
  });
  it("rejects bad URLs", () => {
    expect(() => parseBigQueryUrl("postgres://x/y")).toThrow(/bigquery:\/\//);
    expect(() => parseBigQueryUrl("bigquery://my-project-1/")).toThrow(/dataset/);
    expect(() => parseBigQueryUrl("bigquery://my-project-1/sales?maximumBytesBilled=-1")).toThrow(/positive/);
    expect(() => parseBigQueryUrl("bigquery://My_Project/sales")).toThrow(/project id/);
  });
});

describe("BigQueryDataSource (fake client)", () => {
  it("dry-runs first, then runs with the dataset, byte cap and time limit", async () => {
    const f = fakeClient({ rows: [{ N: 1 }, { N: 2 }, { N: 3 }] });
    const ds = new BigQueryDataSource(f.client, settings);
    const r = await ds.execute("SELECT N FROM SALES_ORDERS", opts);
    expect(r.rows).toEqual([{ N: 1 }, { N: 2 }]);
    expect(r.truncated).toBe(true);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.opts).toMatchObject({ dryRun: true, useLegacySql: false });
    expect(f.calls[1]!.opts).toMatchObject({
      defaultDataset: { projectId: "my-project-1", datasetId: "sales" },
      maximumBytesBilled: "5000",
      jobTimeoutMs: 5000,
      location: "EU",
    });
    expect(f.calls[1]!.opts.dryRun).toBeUndefined();
    expect(ds.dialect).toBe("bigquery");
    expect(ds.baseQualifier).toBe("sales");
  });

  it("refuses anything BigQuery does not report as a SELECT, before running it", async () => {
    const f = fakeClient({ statementType: "DELETE" });
    const ds = new BigQueryDataSource(f.client, settings);
    await expect(ds.execute("DELETE FROM SALES_ORDERS WHERE TRUE", opts)).rejects.toMatchObject({
      code: "SQL_INVALID",
    });
    expect(f.calls).toHaveLength(1); // only the dry run
  });

  it("refuses queries that would scan more than the cap, before running them", async () => {
    const f = fakeClient({ bytes: 6000 });
    const ds = new BigQueryDataSource(f.client, settings);
    await expect(ds.execute("SELECT * FROM SALES_ORDERS", opts)).rejects.toThrow(
      /scan about 6.0 KB, above the 5.0 KB limit/,
    );
    expect(f.calls).toHaveLength(1);
    expect(await ds.compile("SELECT * FROM SALES_ORDERS")).toMatchObject({ ok: false });
  });

  it("cancels on abort and on timeout", async () => {
    const slow = fakeClient({ rows: [{ N: 1 }], delayMs: 400 });
    const ds = new BigQueryDataSource(slow.client, settings);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(ds.execute("SELECT 1", { ...opts, signal: ac.signal })).rejects.toMatchObject({
      code: "QUERY_CANCELLED",
    });
    expect(slow.cancelled()).toBe(1);
    const timeout = fakeClient({
      fail: Object.assign(new Error("Job timed out"), { errors: [{ reason: "timeout" }] }),
    });
    await expect(
      new BigQueryDataSource(timeout.client, settings).execute("SELECT 1", opts),
    ).rejects.toMatchObject({ code: "QUERY_TIMEOUT" });
    const invalid = fakeClient({
      fail: Object.assign(new Error("Unrecognized name: NOPE"), { errors: [{ reason: "invalidQuery" }] }),
    });
    await expect(
      new BigQueryDataSource(invalid.client, settings).execute("SELECT NOPE", opts),
    ).rejects.toMatchObject({ code: "SQL_INVALID" });
  });

  it("reads the catalogue with exact (case-sensitive) names and constraints", async () => {
    const ds = new BigQueryDataSource(fakeClient({}).client, settings);
    expect(await ds.listTables()).toEqual(["Customers", "SALES_ORDERS"]);
    const t = await ds.describeTable("sales_orders");
    expect(t?.name).toBe("SALES_ORDERS");
    expect(t?.columns.find((c) => c.name === "ORDER_ID")).toMatchObject({
      isPrimaryKey: true,
      nullable: false,
    });
    expect(t?.foreignKeys).toEqual([
      { fromTable: "SALES_ORDERS", fromColumn: "CUSTOMER_ID", toTable: "Customers", toColumn: "CUSTOMER_ID" },
    ]);
    expect(await ds.describeTable("NOPE")).toBeUndefined();
  });

  it("passes lookups as query parameters", async () => {
    const f = fakeClient({ rows: [{ REGION_KEY: "2" }] });
    const ds = new BigQueryDataSource(f.client, settings);
    expect(
      await ds.lookup("SELECT REGION_KEY FROM ACCESS WHERE USER_ID = :user_id", { user_id: "CAROL" }),
    ).toEqual([{ REGION_KEY: "2" }]);
    expect(f.calls[1]!.opts).toMatchObject({
      query: "SELECT REGION_KEY FROM ACCESS WHERE USER_ID = @user_id",
      params: { user_id: "CAROL" },
    });
    await expect(ds.lookup("SELECT :missing", {})).rejects.toThrow(/Missing parameter/);
  });
});

describe("normaliseValue", () => {
  it("turns BigQuery values into JSON-friendly ones", () => {
    expect(normaliseValue({ value: "2026-10-01" })).toBe("2026-10-01");
    expect(normaliseValue(12n)).toBe(12);
    expect(normaliseValue(2n ** 70n)).toBe("1180591620717411303424");
    expect(normaliseValue(new Uint8Array([1]))).toBe("[binary]");
    expect(normaliseValue(null)).toBeNull();
  });
});
