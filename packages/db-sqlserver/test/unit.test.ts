/** Offline checks of connection parsing and value conversion (no server needed). */
import { describe, expect, it } from "vitest";
import sql from "mssql";
import { parseConnection, normaliseValue } from "../src/index.js";

describe("parseConnection", () => {
  it("reads sqlserver:// URLs with safe defaults", () => {
    const c = parseConnection("sqlserver://reader:p%40ss@db.example.com:1444/sales") as sql.config;
    expect(c).toMatchObject({
      server: "db.example.com",
      port: 1444,
      database: "sales",
      user: "reader",
      password: "p@ss",
    });
    expect(c.options).toMatchObject({ encrypt: true, trustServerCertificate: false, appName: "asksafe" });
  });

  it("honours encryption options and the default port", () => {
    const c = parseConnection(
      "mssql://u:p@localhost/db?trustServerCertificate=true&encrypt=false",
    ) as sql.config;
    expect(c.port).toBe(1433);
    expect(c.options).toMatchObject({ encrypt: false, trustServerCertificate: true });
  });

  it("passes ADO connection strings through and rejects anything else", () => {
    const ado = "Server=tcp:x.database.windows.net,1433;Database=d;User Id=u;Password=p;Encrypt=true";
    expect(parseConnection(ado)).toBe(ado);
    expect(() => parseConnection("postgres://x/y")).toThrow(/sqlserver:\/\//);
    expect(() => parseConnection("sqlserver://u:p@host")).toThrow(/Name the database/);
  });
});

describe("normaliseValue", () => {
  it("turns dates into ISO text", () => {
    expect(normaliseValue(new Date("2026-10-01T00:00:00Z"))).toBe("2026-10-01");
    expect(normaliseValue(new Date("2026-10-01T08:30:00Z"))).toBe("2026-10-01T08:30:00.000Z");
  });

  it("turns exact BIGINT strings into numbers", () => {
    expect(normaliseValue("42", sql.BigInt)).toBe(42);
    expect(normaliseValue("9223372036854775807", sql.BigInt)).toBe("9223372036854775807");
    expect(normaliseValue("42", sql.NVarChar)).toBe("42");
  });
});
