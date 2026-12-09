# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased] — planned as 0.2.0

### Added
- `@asksafe/db-snowflake`: Snowflake adapter (read-only role, statement time limit, rolled-back transactions,
  compile-only checks).
- `@asksafe/db-bigquery`: Google BigQuery adapter. Every query is dry-run first: it must be a SELECT and scan less
  than `maximumBytesBilled`, which BigQuery also enforces on the job.
- SQL guard rules for Snowflake (`//` comments, `SYSTEM$` functions, `IDENTIFIER()`, `RESULT_SCAN`) and BigQuery
  (`#` comments, triple-quoted and backslash strings, `EXTERNAL_QUERY`, `EXPORT DATA`).
- README: how AskSafe compares with other text-to-SQL tools.
- `@asksafe/db-redis`: Redis support. Keys (Hash, RedisJSON, JSON strings) are mapped to tables in
  `redis-tables.yaml`, drafted by `asksafe init --db redis`; questions are answered from a read-only SQLite
  snapshot refreshed every `refreshSeconds`, so every AskSafe safeguard applies. Only read commands are sent.

## [0.1.0] — 2026-12-06

### Added
- `@asksafe/core`: guarded data agent — SQL guard (SQLite, PostgreSQL, MySQL, SQL Server and Oracle rules), row security with masking,
  privacy modes, admin policy, hash-chained audit log, conversation history, CSV/Excel/HTML exports, golden
  question evaluation, YAML packs and project files, catalogue-based vocabulary drafts, JSON Schemas.
- Built-in SQLite adapter and OpenAI-compatible and Anthropic providers; adapter and provider registries.
- `@asksafe/db-postgres`, `@asksafe/db-mysql` (MySQL 8 / MariaDB) and `@asksafe/db-sqlserver` (SQL Server /
  Azure SQL), each with a SQLite importer for demo data; `@asksafe/db-oracle`; `@asksafe/provider-copilot`.
- `@asksafe/mcp`: MCP server with guarded tools.
- `@asksafe/server`: REST API with OS-user, JWT and SSO-proxy identity, rate limits, exports and a static UI host.
- `@asksafe/react`: chat UI components and REST client.
- `asksafe` CLI: demo, init, ask, chat, history, sql, validate, doctor, eval, seed, whoami, audit-verify, mcp, serve --ui.
- Electron desktop template (`examples/desktop`) with macOS, Windows and Linux installers built on GitHub.
