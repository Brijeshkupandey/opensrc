# AskSafe — roadmap

AskSafe is a generic, open-source successor to a private prototype. The core keeps the prototype's safety
design; everything tied to one company, AI vendor or database becomes a plug-in. Each phase ends with an
exit check that must pass before the next phase starts. Progress is logged in [../PROGRESS.md](../PROGRESS.md).

| Phase | Goal | Exit check | Status |
| --- | --- | --- | --- |
| 0 — Decide and set up | Name, licence, repository skeleton, CI | Repo has licence, README, community files; `pnpm check` passes locally and in CI | ✅ |
| 1 — Core engine | Guarded agent, SQL guard, row security, privacy filter, audit chain, history, jobs, exports, eval — with no domain words | Engine test suite passes against the sales demo pack; no company-specific words in the repo | ✅ |
| 2 — Any AI provider | Provider interface; OpenAI-compatible (Azure, Ollama, LM Studio), Anthropic, GitHub Copilot adapters | Same golden questions pass on at least two providers, one of them local | 🔄 Built; tested with protocol-level mock servers. A live run on a real model (cloud and local) is still to do. |
| 3 — Any database | Adapter interface; SQLite and Postgres with read-only sessions, timeouts and row limits | Golden questions pass on both; every unsafe query blocked on both | ✅ |
| 4 — Packs and `init` | Pack format spec (YAML + JSON schema), validator, `init` wizard that drafts a pack from the catalogue | Postgres URL → working pack in under 15 minutes; **release 0.1** (CLI + MCP server) | ✅ |
| 5 — Interfaces | REST server (identity from header or JWT), React chat components | An example web app embeds the chat in under 50 lines of set-up | ✅ |
| 6 — Desktop template | Electron shell, rebranded by configuration; macOS and Windows installers | End-to-end tests pass for one demo pack | ✅ (installers configured, not yet built) |
| 7 — Docs and community | Docs site, quick start, "write your first pack", more adapters (MySQL, SQL Server, Oracle, DuckDB) | **Release 1.0** and announcement | 🔄 Docs done; more adapters (MySQL, SQL Server, DuckDB) and the public 1.0 release still to do. |

## Planned packages

| Package | Purpose |
| --- | --- |
| `@asksafe/core` | Agent loop, contracts, SQL guard, row security, privacy, audit, history, jobs, exports, eval |
| `@asksafe/provider-openai`, `-anthropic`, `-copilot` | AI provider adapters |
| `@asksafe/db-sqlite`, `-postgres`, … | Database adapters |
| `@asksafe/cli` | Command line: `ask`, `chat`, `init`, `validate`, `eval`, `audit-verify`, `doctor` |
| `@asksafe/mcp` | MCP server for Claude, Copilot, Cursor and other assistants |
| `@asksafe/server` | REST server |
| `@asksafe/react` | Chat UI components (answer card, table, chart, SQL tab, export) |
| `@asksafe/web` (private) | The browser app served by `asksafe serve --ui` |
| `examples/desktop` | Electron desktop template |

## Decisions

| Date | Decision |
| --- | --- |
| 2026-12-06 | Name **AskSafe** ("Natural Query" is already used by other text-to-SQL packages). |
| 2026-12-06 | Licence **Apache-2.0**. |
| 2026-12-06 | Personal project, written fresh; no code history, names, schemas or data from any employer. |
| 2026-12-06 | Keep the repository local until it is ready; publish to the maintainer's personal GitHub later. |
| 2026-12-06 | SQLite, OpenAI-compatible and Anthropic built into the core (no extra dependencies); PostgreSQL, Oracle and Copilot as plug-in packages loaded by name. |
| 2026-12-06 | Projects are described by `asksafe.yaml`; secrets only as `${ENV}` references. |
| 2026-12-06 | The AI provider is created on first use, so the MCP tools and developer commands work without one. |
| 2026-12-06 | REST identity never comes from the request: OS user (loopback only), JWT or SSO proxy secret. |
| 2026-12-06 | Desktop template = REST server inside Electron with a per-launch token, reusing the browser UI. |
