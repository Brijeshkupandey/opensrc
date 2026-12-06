# Interfaces

## Command line

```text
asksafe demo [folder]          demo project with generated sales data
asksafe init [folder] …        project for your database (drafts a pack)
asksafe ask "<question>"       --sql, --json, --session <id>
asksafe chat                   conversation with history (/help, /history, /open, /export, /sql …)
asksafe history | show <n>     saved conversations
asksafe tables | describe <t> | search "<words>"
asksafe sql "<SELECT …>"       run SQL through the same guard and row security
asksafe validate | prompt | doctor | whoami | audit-verify
asksafe eval [--reference-only] [--only a,b] [--category c] [-v]
asksafe seed                   rebuild the pack's demo database
asksafe mcp                    MCP server (stdio)
asksafe serve [--ui]           REST API (and browser app)
```

The user is your operating-system login. `--user <name>` is accepted only when the policy sets
`allowIdentityOverride: true` (for testing).

## MCP

`asksafe mcp` gives AI assistants guarded, read-only access. Tools: `get_business_context`,
`search_business_terms`, `list_tables`, `describe_table`, `get_relationships`, `validate_sql`, `run_query`,
`get_query_status`, `cancel_query`, `ask_data_agent`, `list_conversations`, `export_report`. Every query goes
through the guard, row security (as the OS user), the privacy filter and the audit log.

**Claude Desktop** (`claude_desktop_config.json`) and **Claude Code** (`.mcp.json`):

```json
{
  "mcpServers": {
    "sales": { "command": "asksafe", "args": ["mcp", "--project", "/path/to/my-project/asksafe.yaml"] }
  }
}
```

**VS Code / GitHub Copilot Chat** (`.vscode/mcp.json`):

```json
{ "servers": { "sales": { "type": "stdio", "command": "asksafe", "args": ["mcp", "--project", "${workspaceFolder}/asksafe.yaml"] } } }
```

The building-block tools need no AI provider in AskSafe: the assistant in your editor does the reasoning.

## REST API

```bash
asksafe serve --port 8787            # local, every request runs as you
```

| Method and path                       | Body / result                                                  |
| ------------------------------------- | -------------------------------------------------------------- |
| `GET /api/health`                     | `{ ok: true }` (no identity needed)                            |
| `GET /api/info`                       | product, starters, the caller's access, privacy, policy flags  |
| `POST /api/ask`                       | `{ question, sessionId? }` → the answer (summary, rows, report, SQL) |
| `GET /api/conversations?search=`      | the caller's conversations                                     |
| `GET/PATCH/DELETE /api/conversations/:id` | one conversation; PATCH `{ title?, pinned? }`              |
| `POST /api/export`                    | `{ sessionId, seq?, format: csv\|xlsx\|html, allRows?, report? }` → file |

**Identity** never comes from the request body. For shared use choose one:

- **JWT** — `ASKSAFE_JWT_SECRET` (HS256, ≥ 32 characters) or `ASKSAFE_JWT_PUBLIC_KEY_FILE` (RS256/ES256), with
  optional `ASKSAFE_JWT_ISSUER`, `ASKSAFE_JWT_AUDIENCE`, `ASKSAFE_JWT_CLAIM` (default `sub`). Tokens must expire.
- **SSO proxy** — `ASKSAFE_PROXY_SECRET` (≥ 16 characters): the proxy sends the user in `x-forwarded-user`
  (or `ASKSAFE_USER_HEADER`) and the secret in `x-asksafe-proxy-secret`; requests without it are rejected.

Without either, `serve` refuses to listen on anything but 127.0.0.1. Other protections: 64 KB JSON bodies,
`no-store` responses, CORS only for `ASKSAFE_CORS_ORIGINS`, 30 questions per user per minute, a strict
Content-Security-Policy for the UI, and no stack traces in errors.

As a library:

```ts
import { loadProject } from "@asksafe/core";
import { startServer } from "@asksafe/server";
const project = await loadProject("asksafe.yaml");
await startServer({ pack: project.pack, config: project.config, port: 8787, identity: { kind: "jwt", secret: process.env.JWT_SECRET! } });
```

## React

```tsx
import { AskSafeApp, createRestClient } from "@asksafe/react";
import "@asksafe/react/styles.css";

<AskSafeApp
  client={createRestClient({ baseUrl: "https://asksafe.example.com", getToken: () => myToken() })}
  product={{ name: "Sales Assistant", logo: "SA", brand: { 600: "#4f46e5", 700: "#4338ca" } }}
/>;
```

Components: `AskSafeApp`, `ChatView`, `AnswerCard` (table / chart / SQL tabs, report builder, downloads),
`DataTable`, `ChartView`, `Sidebar`. Implement `AskSafeClient` to use another transport.

## Desktop

[`examples/desktop`](../examples/desktop) is an Electron template: it starts the REST server inside the app on
127.0.0.1 with a random per-launch token (added to the window's requests by the main process, so other programs
cannot call it) and shows the chat UI. `pnpm --filter @asksafe/desktop-example start -- --project <asksafe.yaml>`;
installers with `electron-builder` (`dist` script).
