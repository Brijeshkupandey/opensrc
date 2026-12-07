# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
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
