/**
 * Draft a vocabulary (semantic model) from the database catalogue: tables, columns, keys,
 * relationships, likely sensitive columns and categorical columns.
 *
 * The draft is a starting point for a human to review: it has no business metrics or filters
 * (those encode business meaning the catalogue does not hold) and its labels are guesses.
 */
import { stringify } from "yaml";
import type { DataSource, TableInfo } from "../datasource/types.js";
import { SemanticModelSchema, type ColumnDef, type SemanticModelData } from "./model.js";

export interface DraftOptions {
  /** Tables to include (default: every table and view the connected user can see). */
  tables?: string[];
  /** Safety cap on the number of tables (default 60). */
  maxTables?: number;
  /** Read up to 25 distinct values of text columns to spot categorical ones (default true). */
  sampleCategoricals?: boolean;
  /** Vocabulary name. */
  name?: string;
}

export interface DraftResult {
  model: SemanticModelData;
  /** Things the reviewer should know (skipped tables, guesses made). */
  notes: string[];
}

/** Column names that usually hold personal or secret data. Matched on whole words of the name. */
const SENSITIVE_WORDS = [
  "EMAIL",
  "E_MAIL",
  "PHONE",
  "MOBILE",
  "FAX",
  "SSN",
  "SOCIAL_SECURITY",
  "NATIONAL_ID",
  "TAX_ID",
  "TIN",
  "PASSPORT",
  "LICENSE_NUMBER",
  "PASSWORD",
  "PASSWD",
  "PWD",
  "SECRET",
  "TOKEN",
  "API_KEY",
  "SALT",
  "HASH",
  "SALARY",
  "WAGE",
  "DOB",
  "BIRTH",
  "BIRTHDATE",
  "DATE_OF_BIRTH",
  "ADDRESS",
  "STREET",
  "POSTCODE",
  "ZIP",
  "IBAN",
  "SWIFT",
  "ACCOUNT_NUMBER",
  "ACCOUNT_NO",
  "ROUTING",
  "CARD",
  "CARD_NUMBER",
  "CVV",
  "PIN",
  "IP",
  "IP_ADDRESS",
  "LATITUDE",
  "LONGITUDE",
];

const SYSTEM_TABLE = /^(SQLITE_|PG_|V\$|GV\$|INFORMATION_SCHEMA)/i;
const MONEY =
  /(AMOUNT|AMT|PRICE|COST|REVENUE|SALES|TOTAL|BALANCE|FEE|PAYMENT|VALUE|SPEND|BUDGET|LIMIT|MARGIN)$/;
const PERCENT = /(_PCT|_PERCENT|PERCENTAGE|_RATE|_RATIO)$/;

export function isSensitiveName(column: string): boolean {
  const name = column.toUpperCase();
  return SENSITIVE_WORDS.some(
    (w) => name === w || name.startsWith(`${w}_`) || name.endsWith(`_${w}`) || name.includes(`_${w}_`),
  );
}

/** "ORDER_DATE" → "Order date", "customerId" → "Customer id". */
export function humanize(identifier: string): string {
  const words = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\s]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function guessFormat(column: string, dbType: string): ColumnDef["format"] {
  const n = column.toUpperCase();
  const t = dbType.toUpperCase();
  if (/(^|_)ID$|_KEY$|_CODE$|_NO$|_NUMBER$/.test(n)) return "text";
  if (/DATE|TIMESTAMP/.test(t) || /(_DATE|_DAY|_ON|_AT)$/.test(n)) return "date";
  const numeric = /INT|NUM|DEC|REAL|FLOAT|DOUBLE|MONEY|NUMBER/.test(t);
  if (!numeric) return undefined;
  if (PERCENT.test(n)) return "percent";
  if (MONEY.test(n)) return "currency";
  if (/INT/.test(t) || /(COUNT|QTY|QUANTITY|NUM_|_NUM)$/.test(n)) return "integer";
  return "decimal";
}

const isTextType = (t: string) => /CHAR|TEXT|STRING|CLOB|VARCHAR|ENUM/i.test(t) || t.trim() === "";

/** Build a draft vocabulary from what the database reports. */
export async function draftVocabulary(ds: DataSource, opts: DraftOptions = {}): Promise<DraftResult> {
  const notes: string[] = [];
  const max = opts.maxTables ?? 60;
  let tables = opts.tables?.length ? opts.tables : await ds.listTables();
  const system = tables.filter((t) => SYSTEM_TABLE.test(t));
  tables = tables.filter((t) => !SYSTEM_TABLE.test(t));
  if (system.length) notes.push(`Skipped ${system.length} system table(s): ${system.join(", ")}.`);
  if (tables.length > max) {
    notes.push(`Only the first ${max} of ${tables.length} tables were included (use --tables to choose).`);
    tables = tables.slice(0, max);
  }

  const infos: TableInfo[] = [];
  for (const t of tables) {
    const info = await ds.describeTable(t);
    if (!info) notes.push(`Table ${t} was not found and was skipped.`);
    else if (!info.columns.length) notes.push(`Table ${t} has no columns and was skipped.`);
    else infos.push(info);
  }
  if (!infos.length)
    throw new Error("No tables to describe: check the database user's permissions and the schema.");

  const included = new Set(infos.map((i) => i.name.toUpperCase()));
  const sensitiveCount = { n: 0 };
  const entities: SemanticModelData["entities"] = [];
  for (const info of infos) {
    const columns: ColumnDef[] = [];
    for (const c of info.columns) {
      const sensitive = isSensitiveName(c.name);
      if (sensitive) sensitiveCount.n++;
      let categorical = false;
      if (
        opts.sampleCategoricals !== false &&
        !sensitive &&
        !c.isPrimaryKey &&
        isTextType(c.dbType) &&
        !/(^|_)(ID|NAME|DESCRIPTION|COMMENT|NOTE|NOTES|TITLE)$/i.test(c.name)
      ) {
        try {
          const values = await ds.sampleValues(info.name, c.name, 26);
          categorical = values.length > 0 && values.length <= 25;
        } catch {
          // sampling is best effort
        }
      }
      columns.push({
        name: c.name,
        label: humanize(c.name),
        description: "",
        synonyms: [],
        format: guessFormat(c.name, c.dbType),
        sensitive,
        categorical,
      });
    }
    entities.push({
      table: info.name,
      label: humanize(info.name),
      description: "",
      synonyms: [],
      columns,
    });
  }

  const relationships: SemanticModelData["relationships"] = [];
  for (const info of infos)
    for (const fk of info.foreignKeys)
      if (included.has(fk.toTable.toUpperCase()))
        relationships.push({ from: `${fk.fromTable}.${fk.fromColumn}`, to: `${fk.toTable}.${fk.toColumn}` });

  if (sensitiveCount.n) notes.push(`Marked ${sensitiveCount.n} column(s) as sensitive by name: check them.`);
  if (!relationships.length) notes.push("No foreign keys found: add the join paths under relationships.");
  notes.push("No metrics or filters were created: add the business calculations your users ask for.");

  const model = SemanticModelSchema.parse({
    name: opts.name ?? "Draft vocabulary",
    description: `Drafted from ${ds.description}. Review every label, description and sensitive flag.`,
    entities,
    relationships,
    metrics: [],
    filters: [],
  });
  return { model, notes };
}

const HEADER = `# AskSafe vocabulary (semantic model) — DRAFT generated from the database catalogue.
#
# Review before use:
#   - labels, descriptions and synonyms (the words your users say)
#   - sensitive: true columns are never shown to the AI model or users — check every guess
#   - relationships (approved join paths)
#   - add metrics (approved calculations) and filters (approved business conditions)
# Then run: asksafe validate   and add golden questions to golden.yaml.
`;

/** YAML text for a vocabulary, with a review header. Empty defaults are left out to keep it short. */
export function vocabularyYaml(model: SemanticModelData): string {
  const clean = {
    name: model.name,
    description: model.description,
    entities: model.entities.map((e) => ({
      table: e.table,
      label: e.label,
      description: e.description,
      synonyms: e.synonyms,
      columns: e.columns.map((c) => ({
        name: c.name,
        label: c.label,
        ...(c.description ? { description: c.description } : {}),
        ...(c.format ? { format: c.format } : {}),
        ...(c.sensitive ? { sensitive: true } : {}),
        ...(c.categorical ? { categorical: true } : {}),
      })),
    })),
    relationships: model.relationships,
    metrics: model.metrics,
    filters: model.filters,
  };
  return `${HEADER}\n${stringify(clean, { lineWidth: 110 })}`;
}
