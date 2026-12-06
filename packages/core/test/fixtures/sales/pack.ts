/**
 * Test fixture pack: the original sales demo, used to test the generic engine.
 * Includes row-level security (customers by region) and masking for the security tests.
 */
import path from "node:path";
import type { AgentPack } from "../../../src/pack.js";
import { seedDatabase } from "./seed.js";

const dir = import.meta.dirname;

export const salesPack: AgentPack = {
  id: "sales",
  productName: "Sales Test Assistant",
  tagline: "Answers sales questions (engine test fixture).",
  rootDir: dir,
  semanticModelPath: path.join(dir, "sales.yaml"),
  goldenPath: path.join(dir, "golden.yaml"),
  role: "You are the Business Data Agent: a careful analyst who answers business questions from a company database.",
  domainNotes: "Revenue excludes cancelled orders.",
  starters: ["What were our sales last month?"],
  seed: seedDatabase,
  security: {
    keyLabel: "region",
    entitlementsSql: "SELECT REGION_KEY FROM USER_REGION_ACCESS WHERE USER_ID = :user_id",
    tables: {
      CUSTOMERS: { filter: "REGION_ID IN ({{keys}})", mask: {} },
      SALES_ORDERS: {
        filter: "CUSTOMER_ID IN (SELECT CUSTOMER_ID FROM {{base:CUSTOMERS}} WHERE REGION_ID IN ({{keys}}))",
        mask: { ORDER_NUMBER: "last4" },
      },
    },
  },
};
