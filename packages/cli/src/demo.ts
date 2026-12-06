/**
 * `asksafe demo [folder]` — a ready-to-try project with the sales demo pack and a generated SQLite
 * database (about two years of realistic dummy orders). No database server needed.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bold, dim, green, loadPack, todayIso } from "@asksafe/core";

const displayDir = (target: string) => {
  const rel = path.relative(process.cwd(), target);
  return !rel ? "." : rel.startsWith("..") || path.isAbsolute(rel) ? target : rel;
};

export const DEMO_PACK_DIR = fileURLToPath(new URL("../demo/sales", import.meta.url));

export async function runDemo(dir: string, opts: { today?: string; force?: boolean } = {}): Promise<number> {
  const target = path.resolve(dir);
  if (existsSync(target) && readdirSync(target).length && !opts.force) {
    console.error(`${target} is not empty (use --force to use it anyway).`);
    return 1;
  }
  mkdirSync(target, { recursive: true });
  const packDir = path.join(target, "packs", "sales");
  cpSync(DEMO_PACK_DIR, packDir, { recursive: true });
  writeFileSync(
    path.join(target, "asksafe.yaml"),
    `# AskSafe demo project. Change the ai section to your provider; keep keys in .env.
pack: ./packs/sales
database:
  kind: sqlite
  path: ./.asksafe/sales.db
ai:
  provider: openai              # openai | anthropic | copilot (npm i -g @asksafe/provider-copilot)
  model: gpt-4.1
  apiKey: \${OPENAI_API_KEY:-}
  # baseUrl: http://localhost:11434/v1   # e.g. a local model with Ollama (provider: openai)
policy: ./policy.json
${opts.today ? `today: "${opts.today}"          # the demo data ends on this date\n` : ""}`,
  );
  writeFileSync(
    path.join(target, "policy.json"),
    `${JSON.stringify(
      {
        privacyMode: "full",
        exportFormats: ["xlsx", "csv", "html"],
        classification: "Demo data – not real",
        allowIdentityOverride: true,
        enforceEntitlements: true,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(path.join(target, ".gitignore"), ".env\n.asksafe/\nexports/\n");
  writeFileSync(path.join(target, ".env.example"), "OPENAI_API_KEY=\n# ANTHROPIC_API_KEY=\n");

  const pack = await loadPack(packDir);
  const me = os.userInfo().username;
  const r = pack.seed!(path.join(target, ".asksafe", "sales.db"), opts.today ?? todayIso(), {
    grantAllTo: [me],
  });
  console.log(green(`✔ Demo project created in ${target}`));
  console.log(
    dim(
      `  ${Object.values(r.counts)
        .reduce((a, b) => a + b, 0)
        .toLocaleString()} rows of dummy sales data, ${r.start} → ${r.end}`,
    ),
  );
  console.log(`
${bold("Try it")}
  cd ${displayDir(target)}
  cp .env.example .env            # add your OPENAI_API_KEY (or change the ai section)
  asksafe ask "What were our sales last month?" --sql
  asksafe chat

${bold("Without an AI key")}
  asksafe sql "SELECT REGION_NAME, COUNT(*) AS CUSTOMERS FROM CUSTOMERS JOIN REGIONS USING (REGION_ID) GROUP BY 1"
  asksafe sql "SELECT COUNT(DISTINCT REGION_ID) AS REGIONS FROM CUSTOMERS" --user ALICE   # row security
  asksafe eval --reference-only

${dim("Demo users: ALICE (1 region), CAROL (2 regions), BOB (all). The demo policy allows --user for testing.")}`);
  return 0;
}
