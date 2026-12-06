# Getting started

## 1. Install

AskSafe needs [Node.js 22.13 or newer](https://nodejs.org).

```bash
npm install -g asksafe
asksafe --version
```

From source instead: `git clone …`, then `pnpm install && pnpm build`, and use `pnpm asksafe <command>`.

## 2. Try the demo

```bash
asksafe demo my-demo
cd my-demo
```

This creates a project folder:

| File                    | What it is                                                                       |
| ----------------------- | -------------------------------------------------------------------------------- |
| `asksafe.yaml`          | The project: which pack, database, AI provider and policy to use                 |
| `packs/sales/`          | The demo pack: `pack.yaml`, `vocabulary.yaml`, `golden.yaml`, a data generator   |
| `.asksafe/sales.db`     | A generated SQLite database (~2 years of orders for a B2B reseller)              |
| `policy.json`           | The admin policy (the demo one allows `--user` so you can try row security)      |
| `.env.example`          | Environment variables to fill in (copy to `.env`; it is git-ignored)             |

Without an AI provider you can already explore:

```bash
asksafe tables                       # tables, and which ones the pack approves
asksafe describe CUSTOMERS           # approved columns (🔒 = sensitive, never shown)
asksafe search "late deliveries"     # business terms in the vocabulary
asksafe sql "SELECT SEGMENT, COUNT(*) AS N FROM CUSTOMERS GROUP BY SEGMENT"
asksafe sql "SELECT COUNT(DISTINCT REGION_ID) AS N FROM CUSTOMERS" --user CAROL   # row security: 2 regions
asksafe eval --reference-only        # every golden question's reference SQL is valid; unsafe SQL is blocked
```

## 3. Connect an AI model

Pick one and edit the `ai:` section of `asksafe.yaml`. Keys belong in `.env`, never in the YAML file.

| Provider                       | `ai:` settings                                                           | `.env`               |
| ------------------------------ | ------------------------------------------------------------------------ | -------------------- |
| OpenAI                         | `provider: openai`, `model: gpt-4.1`                                     | `OPENAI_API_KEY=…`   |
| Anthropic                      | `provider: anthropic`, `model: claude-sonnet-5-5`                        | `ANTHROPIC_API_KEY=…` |
| Local model (Ollama)           | `provider: openai`, `model: llama3.1`, `baseUrl: http://localhost:11434/v1` | —                    |
| Azure OpenAI or other gateways | `provider: openai`, `model: <deployment>`, `baseUrl: <endpoint>/openai/v1` | `LLM_API_KEY=…`      |
| GitHub Copilot                 | `provider: copilot` (sign in once with `copilot login`)                  | —                    |

Then:

```bash
asksafe doctor                                   # checks Node.js, database, vocabulary and AI provider
asksafe ask "What were our sales last month?" --sql
asksafe chat                                     # conversation with history; type /help
asksafe serve --ui                               # browser app at http://127.0.0.1:8787
```

## 4. Your own database

```bash
export DATABASE_URL=postgres://reader:password@host:5432/db
asksafe init my-project --db postgres --schema public --id mydata --name "My Data Assistant"
```

or `--db mysql` / `--db sqlserver` with `DATABASE_URL`, or `--db sqlite --path data.db`, or `--db oracle` with
`DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING`. See [databases](databases.md).
Then follow the printed next steps and read [Writing a pack](packs.md). Use a **read-only database account**
([how](databases.md)).
