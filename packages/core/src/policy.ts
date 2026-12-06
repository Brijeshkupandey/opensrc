/**
 * Security policy: the rules an administrator sets and a user cannot loosen.
 *
 * Apps read it from an admin-managed file (see docs/security.md); the CLI uses defaults, POLICY_FILE or --policy.
 * Every field has a safe default so a missing file still gives a locked-down configuration.
 */
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

/**
 * What the AI model may see of query results.
 * - full: up to `modelResultRows` result rows.
 * - summary: column names, row count and per-column statistics (totals, min/max, distinct counts) — never rows.
 * - metadata: column names and row count only.
 * The user always sees the full result in the app; this only limits what leaves for the AI model.
 */
export const PrivacyMode = z.enum(["full", "summary", "metadata"]);
export type PrivacyMode = z.infer<typeof PrivacyMode>;

const PRIVACY_ORDER: PrivacyMode[] = ["full", "summary", "metadata"];

/** The stricter of two privacy modes. */
export function stricterPrivacy(a: PrivacyMode, b: PrivacyMode): PrivacyMode {
  return PRIVACY_ORDER.indexOf(a) >= PRIVACY_ORDER.indexOf(b) ? a : b;
}

export const ExportFormatName = z.enum(["xlsx", "csv", "pdf", "html"]);

export const SecurityPolicy = z.object({
  /** Minimum privacy level; users may choose a stricter one, never a looser one. */
  privacyMode: PrivacyMode.default("full"),
  /** AI providers users may select (e.g. "openai", "anthropic", "copilot"). Empty = any. */
  allowedProviders: z.array(z.string().min(1)).default([]),
  /** Allowed AI endpoint base URLs (prefix match), for providers that call a URL. Empty = any. */
  allowedBaseUrls: z.array(z.string()).default([]),
  /** Upper bound for rows per answer (users can set lower). */
  maxRows: z.number().int().min(10).max(1_000_000).default(5000),
  /** Download formats offered to users ("pdf" is accepted for older policy files and ignored). Empty = downloads disabled. */
  exportFormats: z.array(ExportFormatName).default(["xlsx", "csv", "html"]),
  /** Label printed on every screen and export. */
  classification: z.string().min(1).max(80).default("Confidential – Internal"),
  /** Add the classification as the first line of CSV files (some tools cannot read it, so off by default). */
  csvLabelLine: z.boolean().default(false),
  /** Delete conversations older than this many days (0 = keep). */
  historyRetentionDays: z.number().int().min(0).max(3650).default(90),
  /** Apply per-user entitlements defined by the agent pack. Turn off only for single-user demos. */
  enforceEntitlements: z.boolean().default(true),
  /** Show the generated SQL to users. */
  showSql: z.boolean().default(true),
  /** Allow the signed-in user name to be overridden (testing only). */
  allowIdentityOverride: z.boolean().default(false),
  /** Allow developer tools in the desktop app. */
  allowDevTools: z.boolean().default(false),
  /** Days to keep audit log files (0 = keep forever; deletion is left to your log tooling). */
  auditRetentionDays: z.number().int().min(0).max(36500).default(0),
});
export type SecurityPolicy = z.infer<typeof SecurityPolicy>;

export const defaultPolicy = (): SecurityPolicy => SecurityPolicy.parse({});

/** Read and validate a policy file. Missing file → defaults. Invalid file → error (fail closed). */
export function loadPolicy(file?: string): SecurityPolicy {
  if (!file || !existsSync(file)) return defaultPolicy();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Security policy ${file} is not valid JSON: ${(err as Error).message}`);
  }
  const r = SecurityPolicy.safeParse(raw);
  if (!r.success)
    throw new Error(
      `Security policy ${file} is invalid: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return r.data;
}

/** Throws if the AI provider settings are not allowed by the policy. */
export function assertProviderAllowed(policy: SecurityPolicy, provider: string, baseUrl?: string): void {
  if (policy.allowedProviders.length && !policy.allowedProviders.includes(provider))
    throw new Error(`The AI provider "${provider}" is not allowed by the security policy.`);
  if (baseUrl !== undefined && policy.allowedBaseUrls.length) {
    const url = (baseUrl ?? "").trim();
    if (!policy.allowedBaseUrls.some((p) => url.toLowerCase().startsWith(p.toLowerCase())))
      throw new Error(`The AI endpoint ${url || "(empty)"} is not on the security policy's allowed list.`);
  }
}
