import path from "node:path";
import { SqliteDataSource } from "../src/datasource/index.js";
import { SemanticModel } from "../src/semantic/model.js";
import type { GuardPolicy } from "../src/guardrails/sql-guard.js";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const TEST_DB = path.join(ROOT, ".data", "test.db");
export const TODAY = "2026-10-22";
export const MODEL_PATH = path.join(ROOT, "test", "fixtures", "sales", "sales.yaml");

export const testModel = () => SemanticModel.load(MODEL_PATH, "sqlite", TODAY);
export const testDataSource = () => new SqliteDataSource(TEST_DB);
export const testPolicy = (model = testModel()): GuardPolicy => ({
  dialect: "sqlite",
  allowedTables: new Set(model.tables),
  sensitiveColumns: model.sensitiveColumns(),
});

export const REVENUE = "SUM(ORDER_LINES.QUANTITY * ORDER_LINES.UNIT_PRICE * (1 - ORDER_LINES.DISCOUNT_PCT))";
