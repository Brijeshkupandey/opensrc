# AskSafe

**Ask your database questions in plain English — safely.**

AskSafe turns a question such as *"What were our sales last month by region?"* into a read-only SQL query,
runs it, and answers with a short summary, a table, a chart and the SQL it used. It works with **SQLite,
PostgreSQL, MySQL/MariaDB, SQL Server, Oracle and Redis** (and any database you write an adapter for), described in a
small **pack** that `asksafe init` drafts from the database itself (tables, approved business terms, who may
see what), any AI model
(OpenAI-compatible, Anthropic, local models through Ollama, GitHub Copilot), and from wherever you work:
the command line, a browser, a desktop app, your own app, or AI assistants through MCP.

Most text-to-SQL tools leave the hard parts — keeping data safe — to you. In AskSafe they are built in and free:

| Guarantee           | What it means                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Read-only**       | A SQL guard lets only one `SELECT` / `WITH` statement through, on approved tables; databases run it in a read-only transaction. |
| **Row security**    | Each user sees only the rows they are entitled to; sensitive columns can be masked (`****1234`) or hidden.                     |
| **Privacy modes**   | An admin decides what the AI model may see: result rows, totals only, or column names only.                                   |
| **Audit log**       | Every question, query and download is written to a hash-chained, tamper-evident log (`asksafe audit-verify`).                  |
| **Admin policy**    | One policy file caps rows, allowed AI endpoints, downloads, history retention and more — users cannot loosen it.              |
| **Golden tests**    | Known questions with reference SQL check that answers stay correct when the pack, model or database changes.                  |

![AskSafe answering a question with a chart](docs/screenshots/answer-chart.png)

## Try it in two minutes

Requires [Node.js 22.13+](https://nodejs.org).

```bash
npm install -g asksafe
asksafe demo my-demo          # a project with ~85,000 rows of generated sales data (SQLite)
cd my-demo
cp .env.example .env          # add OPENAI_API_KEY, or edit the ai: section (see below)
asksafe ask "What were our sales last month?" --sql
asksafe serve --ui            # chat in your browser at http://127.0.0.1:8787
```

No AI key yet? These work without one:

```bash
asksafe sql "SELECT COUNT(DISTINCT REGION_ID) AS REGIONS FROM CUSTOMERS" --user ALICE   # row security: 1
asksafe sql "DELETE FROM CUSTOMERS"                                                    # blocked by the guard
asksafe eval --reference-only                                                          # golden questions check
```

Use a local model instead of a cloud key — edit `asksafe.yaml`:

```yaml
ai:
  provider: openai # any OpenAI-compatible endpoint
  model: llama3.1
  baseUrl: http://localhost:11434/v1 # Ollama
```

## Use it with your own database

```bash
export DATABASE_URL=postgres://reader:password@db.example.com:5432/sales
asksafe init my-project --db postgres --schema sales --id sales --name "Sales Assistant"
cd my-project && cp .env.example .env
asksafe validate && asksafe doctor
```

The same works for `--db mysql` (`mysql://…:3306/db`), `--db sqlserver` (`sqlserver://…:1433/db`),
`--db oracle`, `--db redis` (`redis://…:6379/0`) and `--db sqlite --path file.db` — see
[Databases](docs/databases.md).

`init` reads the database catalogue and drafts a pack: tables, columns, relationships, likely sensitive
columns (e-mail, phone, salary, …) and categorical columns. Review it, add your business metrics, and you are
ready. See [Writing a pack](docs/packs.md).

## Ways to use AskSafe

| Where                    | How                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| Terminal                 | `asksafe ask`, `asksafe chat` (history, follow-ups, `/export`)                                            |
| Browser                  | `asksafe serve --ui`                                                                                     |
| Claude, Copilot, Cursor  | `asksafe mcp` — an MCP server with the same guardrails ([setup](docs/interfaces.md#mcp))                 |
| Your app's backend       | `asksafe serve` REST API with SSO-proxy or JWT identity, or `@asksafe/core` as a library                 |
| Your app's frontend      | `@asksafe/react` components                                                                              |
| Desktop                  | the Electron template in [`examples/desktop`](examples/desktop)                                          |

## Packages

| Package                                         | Purpose                                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------- |
| [`asksafe`](packages/cli)                       | Command line: demo, init, ask, chat, eval, serve, mcp, …                          |
| [`@asksafe/core`](packages/core)                | The engine: agent loop, SQL guard, row security, privacy, audit, exports, eval    |
| [`@asksafe/db-postgres`](packages/db-postgres)  | PostgreSQL adapter                                                                |
| [`@asksafe/db-mysql`](packages/db-mysql)        | MySQL 8 and MariaDB adapter                                                       |
| [`@asksafe/db-sqlserver`](packages/db-sqlserver) | SQL Server and Azure SQL adapter                                                  |
| [`@asksafe/db-oracle`](packages/db-oracle)      | Oracle adapter (Thin mode, no Instant Client)                                     |
| [`@asksafe/db-redis`](packages/db-redis)        | Redis adapter: keys mapped to tables, read-only snapshot                          |
| [`@asksafe/provider-copilot`](packages/provider-copilot) | GitHub Copilot as the AI provider                                        |
| [`@asksafe/mcp`](packages/mcp)                  | MCP server                                                                        |
| [`@asksafe/server`](packages/server)            | REST API                                                                          |
| [`@asksafe/react`](packages/react)              | React chat UI                                                                     |

SQLite and the OpenAI-compatible and Anthropic providers are built into the core.

## Documentation

- [Getting started](docs/getting-started.md)
- [Configuration: asksafe.yaml, environment variables, policy](docs/configuration.md)
- [Writing a pack: vocabulary, row security, golden questions](docs/packs.md)
- [Databases: SQLite, PostgreSQL, MySQL, SQL Server, Oracle, Redis, writing an adapter](docs/databases.md)
- [AI providers: OpenAI, Azure, Ollama, Anthropic, Copilot](docs/ai-providers.md)
- [Interfaces: CLI, MCP, REST API, React, desktop](docs/interfaces.md)
- [Security model](docs/security.md) · [Architecture](docs/architecture.md) · [Roadmap](docs/PLAN.md)

## Status

Version 0.1 — all phases of the [roadmap](docs/PLAN.md) are implemented and tested (see [PROGRESS.md](PROGRESS.md)).
Not yet published to npm; until then build from source:

```bash
git clone <this repository> && cd asksafe
pnpm install && pnpm build
pnpm asksafe demo ../my-demo
pnpm asksafe serve --ui --project ../my-demo/asksafe.yaml
```

## Contributing

Contributions are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE) © 2026 Brijesh Kumar Pandey and the AskSafe contributors.
