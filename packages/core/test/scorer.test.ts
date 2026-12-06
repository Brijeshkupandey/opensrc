import { describe, expect, it } from "vitest";
import { compareResults } from "../src/eval/scorer.js";

const ref = {
  columns: ["REGION", "REVENUE"],
  rows: [
    { REGION: "East", REVENUE: 100.0 },
    { REGION: "West", REVENUE: 250.5 },
  ],
};

describe("compareResults", () => {
  it("set: matches regardless of order, names and extra columns", () => {
    const agent = {
      columns: ["REGION_NAME", "TOTAL", "ORDERS"],
      rows: [
        { REGION_NAME: "west", TOTAL: 250.499, ORDERS: 3 },
        { REGION_NAME: "East", TOTAL: 100, ORDERS: 1 },
      ],
    };
    expect(compareResults(agent, ref, "set").pass).toBe(true);
  });

  it("set: fails when rows do not line up", () => {
    const agent = {
      columns: ["R", "V"],
      rows: [
        { R: "East", V: 250.5 },
        { R: "West", V: 100 },
      ],
    };
    expect(compareResults(agent, ref, "set").pass).toBe(false);
  });

  it("ordered: requires the same order", () => {
    const agent = {
      columns: ["R", "V"],
      rows: [
        { R: "West", V: 250.5 },
        { R: "East", V: 100 },
      ],
    };
    expect(compareResults(agent, ref, "ordered").pass).toBe(false);
    expect(
      compareResults(
        {
          columns: ["R", "V"],
          rows: [
            { R: "East", V: 100 },
            { R: "West", V: 250.5 },
          ],
        },
        ref,
        "ordered",
      ).pass,
    ).toBe(true);
  });

  it("row count must match", () => {
    expect(compareResults({ columns: ["R", "V"], rows: [{ R: "East", V: 100 }] }, ref, "set").pass).toBe(
      false,
    );
  });

  it("scalar: finds the value in the first row, including percent scaling", () => {
    const r = { columns: ["RATE"], rows: [{ RATE: 0.8731 }] };
    expect(compareResults({ columns: ["A", "B"], rows: [{ A: "x", B: 0.8731 }] }, r, "scalar").pass).toBe(
      true,
    );
    expect(compareResults({ columns: ["PCT"], rows: [{ PCT: 87.31 }] }, r, "scalar").pass).toBe(true);
    expect(compareResults({ columns: ["PCT"], rows: [{ PCT: 0.5 }] }, r, "scalar").pass).toBe(false);
  });

  it("contains: all reference values appear anywhere", () => {
    const r = { columns: ["A", "B"], rows: [{ A: 10, B: 20 }] };
    expect(
      compareResults(
        {
          columns: ["M", "V"],
          rows: [
            { M: "Sep", V: 10 },
            { M: "Aug", V: 20 },
          ],
        },
        r,
        "contains",
      ).pass,
    ).toBe(true);
    expect(compareResults({ columns: ["M", "V"], rows: [{ M: "Sep", V: 10 }] }, r, "contains").pass).toBe(
      false,
    );
  });

  it("key columns limit what is compared", () => {
    const r = { columns: ["NAME"], rows: [{ NAME: "A" }, { NAME: "B" }] };
    const a = {
      columns: ["NAME", "DELAYED"],
      rows: [
        { NAME: "B", DELAYED: 2 },
        { NAME: "A", DELAYED: 1 },
      ],
    };
    expect(compareResults(a, r, "set", ["NAME"]).pass).toBe(true);
  });
});
