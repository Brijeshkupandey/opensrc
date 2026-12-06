/**
 * Writes JSON Schemas for the YAML files (pack.yaml, vocabulary.yaml, asksafe.yaml) and policy.json, for
 * editor completion. Run: pnpm --filter @asksafe/core gen:schemas
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PackManifest } from "../src/pack.js";
import { ProjectFile } from "../src/project.js";
import { SecurityPolicy } from "../src/policy.js";
import { SemanticModelSchema } from "../src/semantic/model.js";

export const SCHEMAS = {
  "pack.schema.json": PackManifest,
  "vocabulary.schema.json": SemanticModelSchema,
  "asksafe.schema.json": ProjectFile,
  "policy.schema.json": SecurityPolicy,
};

export function schemaText(schema: z.ZodType): string {
  return `${JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }), null, 2)}\n`;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = path.resolve(import.meta.dirname, "..", "schemas");
  for (const [file, schema] of Object.entries(SCHEMAS))
    writeFileSync(path.join(dir, file), schemaText(schema));
  console.log(`Wrote ${Object.keys(SCHEMAS).length} schemas to ${dir}`);
}
