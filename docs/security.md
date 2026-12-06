# Security model

AskSafe lets people and AI assistants ask questions of a database. The AI model is treated as **untrusted**:
it can be wrong, and a crafted question or crafted data could try to steer it. Every protection is therefore
enforced in code, outside the model.

## Controls

| # | Control | How it is enforced | Tests |
| - | ------- | ------------------ | ----- |
| S1 | Read-only | SQL guard: one `SELECT`/`WITH` statement, blocked keywords (DML, DDL, `COPY`, `SET`, …), blocked functions (`pg_*`, `dblink`, `*_to_xml`, `DBMS_*`, `UTL_*`, …), keywords hidden in comments or strings are handled, no bind variables; plus read-only connections/transactions in every adapter | core `guardrails`, postgres "read-only" |
| S2 | Approved data only | Only tables in the vocabulary; sensitive columns can never be selected; schema-qualified names and system catalogues are rejected | core `guardrails`, `security` |
| S3 | Row security | Restricted tables are replaced by filtered, masked views of the same name before execution; entitlements come from a trusted lookup, not the model | core `security`, postgres, server |
| S4 | Identity | CLI/MCP: the OS login; `--user`/`AGENT_USER` only if the policy allows. REST: OS user on 127.0.0.1 only, or a verified JWT (HS256/RS256/ES256, expiry required, `alg: none` refused), or an SSO proxy proving a shared secret. The user never comes from the request body | server `identity`, cli |
| S5 | Privacy modes | What leaves for the AI model: rows, statistics only, or column names only; the policy sets the minimum | core `security` |
| S6 | Conversation privacy | History is per user; another user's conversation id gives "not found" | core `history`, server |
| S7 | Audit | Hash-chained JSON-lines log of questions, SQL, row counts, exports and errors; `asksafe audit-verify` detects edits | core `security`, cli |
| S8 | Limits | Row caps, query timeouts with cancellation, tool-call and retry limits, request size and rate limits | core, postgres, server |
| S9 | Admin policy | One file, validated strictly; invalid → refuse to run; users can only make it stricter | core `security`, cli |
| S10 | Secrets | `${ENV}` references in project files, `.env` git-ignored, `doctor` warns about literal secrets; secrets never reach the model or the UI | cli |
| S11 | Exports | Only allowed formats; classification label on every file; re-runs go through the guard and row security; recorded in the audit log | core `export`, server |
| S12 | Web and desktop | Strict CSP, no-store, nosniff, frame denial, CORS allow-list, static files confined to the UI folder; desktop API guarded by a per-launch token | server, desktop |

## Recommended production set-up

1. A read-only database account on reporting views, ideally on a replica ([databases](databases.md)).
2. Row security also in the database (views, PostgreSQL RLS policies, Oracle VPD) — AskSafe's layer is
   defence in depth.
3. An AI endpoint your organisation approves; set `allowedProviders`, `allowedBaseUrls` and a `privacyMode`
   minimum in the policy.
4. For shared use, `asksafe serve` behind your SSO with JWT or proxy identity, over HTTPS.
5. Ship the audit folder (`.asksafe/audit`) to your log system and run `audit-verify` regularly.
6. Keep golden questions for every important business term and run `asksafe eval` before changes go live.

## Known limits

- The guard is a strict allow-list parser, not a full SQL parser; it errs on the side of blocking.
- Row security relies on unqualified table names resolving to the restricted views; keep it also in the database.
- The AI can still misunderstand a question. Answers show the SQL and assumptions so people can check them.

Report vulnerabilities privately — see [SECURITY.md](../SECURITY.md).
