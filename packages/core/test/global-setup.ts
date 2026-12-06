import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** Seeds a deterministic test database (fixed "today") once per test run. */
export default function setup() {
  const root = path.resolve(import.meta.dirname, "..");
  const out = path.join(root, ".data", "test.db");
  if (!existsSync(out) || process.env.RESEED === "1") {
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "--import",
        "tsx",
        "-e",
        `import("./test/fixtures/sales/seed.ts").then((m) => m.seedDatabase(${JSON.stringify(out)}, "2026-10-22"))`,
      ],
      { cwd: root, stdio: "inherit" },
    );
  }
}
