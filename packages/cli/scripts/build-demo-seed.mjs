#!/usr/bin/env node
// Transpiles the demo seed (TypeScript, shared with the core test fixture) to plain JavaScript,
// so the demo pack runs on plain Node.js. Run after changing the fixture seed: pnpm -s build:demo
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const fixture = path.resolve(root, "../core/test/fixtures/sales");
const out = path.join(root, "demo", "sales");
const banner =
  "// GENERATED from packages/core/test/fixtures/sales by scripts/build-demo-seed.mjs — do not edit.\n";
for (const name of ["seed", "schema"]) {
  const src = readFileSync(path.join(fixture, `${name}.ts`), "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: false,
    },
  }).outputText;
  // .mjs so the files are ES modules whatever folder the pack is copied to.
  writeFileSync(
    path.join(out, `${name}.mjs`),
    banner + js.replace('from "./schema.js"', 'from "./schema.mjs"'),
  );
}
console.log("Demo seed written to demo/sales/seed.mjs and schema.mjs");
