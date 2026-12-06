# Architecture

```
            CLI          MCP server        REST server + browser UI       Desktop (Electron)
         (asksafe)      (@asksafe/mcp)        (@asksafe/server, web)        (examples/desktop)
              \               |                       |                           /
               \______________|_______________________|__________________________/
                                              |
                                     @asksafe/core  — DataAgent
     ┌──────────────────────────────────────────────────────────────────────────────────────┐
     │ system prompt ← pack (role, rules) + vocabulary + dates + dialect rules              │
     │ tools: search terms · describe · relationships · validate · run_query · submit       │
     │ SQL guard → row security (CTE views + masking) → query jobs (timeout, cancel)        │
     │ privacy filter (what the model sees) · audit chain · history · exports · golden eval │
     └──────────────────────────────────────────────────────────────────────────────────────┘
              |                                                     |
     Database adapters (registry)                         AI providers (registry)
     sqlite (built in) · postgres · mysql · sqlserver · oracle · yours        openai-compatible · anthropic (built in) · copilot · yours
```

## How one question is answered

1. The host (CLI, MCP, REST, desktop) identifies the user and passes the question with the conversation id.
2. The agent loads the user's entitlements with the pack's trusted lookup.
3. The model receives the system prompt (pack role and rules, vocabulary overview, exact dates, dialect rules)
   and the recent conversation.
4. The model calls tools: it searches business terms, describes tables, and writes SQL.
5. `run_query`: the guard checks the SQL; row security wraps restricted tables; the adapter runs it read-only
   with a timeout. The model sees the result only as the privacy mode allows.
6. `submit_answer`: summary, the query to show, assumptions and a report definition (columns, chart).
7. The agent stores the turn, writes the audit entry and returns the answer to the host.

## Extension points

| What                | How                                                             |
| ------------------- | --------------------------------------------------------------- |
| A database          | `registerDataSource(kind, factory)` — package `@asksafe/db-<kind>` |
| An AI provider      | `registerProvider(name, factory, defaultBaseUrl)` — `@asksafe/provider-<name>` |
| Your data           | a pack folder (`pack.yaml`, `vocabulary.yaml`, `golden.yaml`)   |
| Identity (REST)     | `identity` option: OS user, JWT, proxy header or your function  |
| UI transport        | implement `AskSafeClient` for `@asksafe/react`                  |
