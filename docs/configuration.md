# Configuration

AskSafe reads, in this order (later wins): built-in defaults → environment variables (and `.env` in the project
folder) → `asksafe.yaml`. The **policy** caps everything a user setting can ask for.

## asksafe.yaml

```yaml
pack: ./packs/sales            # folder with pack.yaml (required)
database:
  kind: postgres               # sqlite | postgres | mysql | sqlserver | oracle | snowflake | bigquery | redis | any adapter
  url: ${DATABASE_URL}         # ${NAME} = environment variable; ${NAME:-default} gives a default
  schema: sales
# dialect: postgres            # only for adapters whose kind is not a dialect name
ai:
  provider: openai             # openai | anthropic | copilot | any installed provider
  model: gpt-4.1
  apiKey: ${OPENAI_API_KEY:-}
  # baseUrl: http://localhost:11434/v1
policy: ./policy.json          # must exist when set
dataDir: ./.asksafe            # history, audit log, exports (default .asksafe)
privacyMode: summary           # the user's choice; the policy minimum still applies
# today: "2026-10-22"          # fixed date (demos and tests)
limits:
  maxRows: 1000                # rows per answer (capped by policy.maxRows)
  modelResultRows: 50          # rows the AI may see in "full" privacy mode
  queryTimeoutMs: 60000
  maxToolCalls: 20
  maxSqlAttempts: 3
plugins: ["@asksafe/db-postgres"]   # optional; adapters named by kind load automatically
```

| `database` field | Used by        | Meaning                                         |
| ---------------- | -------------- | ----------------------------------------------- |
| `path`           | sqlite, redis  | SQLite file, or the Redis mapping file (relative to the project) |
| `url`            | postgres       | `postgres://user:password@host:5432/db?sslmode=require` |
| `user`, `password`, `connectString` | oracle | Account and Easy Connect string (`host:1521/service`) |
| `schema`         | postgres, mysql, sqlserver, oracle | Schema (MySQL: database) that owns the tables |
| `poolMax`        | all except sqlite | Connection pool size (default 4)             |

`asksafe doctor` warns when a password, key or URL with a password is written directly in the file.

## Environment variables

| Variable                                   | Meaning                                                   |
| ------------------------------------------ | --------------------------------------------------------- |
| `ASKSAFE_DB`                               | Database kind (default `sqlite`)                          |
| `SQLITE_PATH`, `DATABASE_URL`              | SQLite file, Postgres URL                                 |
| `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING`, `DB_SCHEMA`, `DB_POOL_MAX` | Oracle / generic connection settings |
| `SQL_DIALECT`                              | `sqlite`, `postgres`, `mysql`, `sqlserver` or `oracle` when the kind is not one |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY` | AI provider settings                      |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN` | Provider keys                                  |
| `AGENT_MAX_ROWS`, `AGENT_MODEL_RESULT_ROWS`, `AGENT_QUERY_TIMEOUT_MS`, `AGENT_MAX_TOOL_CALLS`, `AGENT_MAX_SQL_ATTEMPTS` | Limits |
| `AGENT_TODAY`, `AGENT_DATA_DIR`, `AGENT_PRIVACY_MODE`, `POLICY_FILE` | Fixed date, data folder, privacy, policy |
| `AGENT_USER`                               | MCP server user, only if the policy allows identity override |
| `AGENT_EXPORT_DIR`                         | Where `chat /export` and the MCP `export_report` tool write |
| `ASKSAFE_JWT_SECRET`, `ASKSAFE_JWT_PUBLIC_KEY_FILE`, `ASKSAFE_JWT_ISSUER`, `ASKSAFE_JWT_AUDIENCE`, `ASKSAFE_JWT_CLAIM` | `serve` with JWT identity |
| `ASKSAFE_PROXY_SECRET`, `ASKSAFE_USER_HEADER` | `serve` behind an SSO proxy                           |
| `ASKSAFE_CORS_ORIGINS`                     | `serve`: comma-separated browser origins allowed          |

## policy.json

An administrator's file. Every field has a safe default; an invalid file stops AskSafe (fail closed).

| Field                   | Default                    | Meaning                                                                   |
| ----------------------- | -------------------------- | ------------------------------------------------------------------------- |
| `privacyMode`           | `full`                     | Minimum privacy: `full` (rows), `summary` (totals only), `metadata` (column names) |
| `allowedProviders`      | `[]` (any)                 | AI providers users may select                                             |
| `allowedBaseUrls`       | `[]` (any)                 | Allowed AI endpoints (prefix match; checked against the provider default too) |
| `maxRows`               | `5000`                     | Upper bound for rows per answer and per download                         |
| `exportFormats`         | `["xlsx","csv","html"]`    | Downloads offered; `[]` turns downloads off                              |
| `classification`        | `Confidential – Internal`  | Label on every screen and file                                            |
| `csvLabelLine`          | `false`                    | Put the label as the first line of CSV files                             |
| `historyRetentionDays`  | `90`                       | Conversations older than this are deleted (0 = keep)                     |
| `enforceEntitlements`   | `true`                     | Apply the pack's row security                                             |
| `showSql`               | `true`                     | Show the generated SQL to users                                           |
| `allowIdentityOverride` | `false`                    | Allow `--user` / `AGENT_USER` (testing only)                              |
| `allowDevTools`         | `false`                    | Reserved for desktop hosts                                                |
| `auditRetentionDays`    | `0` (keep)                 | Delete audit files older than this                                        |
