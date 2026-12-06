# @asksafe/db-oracle

Oracle Database adapter for AskSafe (node-oracledb Thin mode — no Instant Client). Every query runs in
`SET TRANSACTION READ ONLY` with a call timeout and `break()` for cancellation.

```yaml
database: { kind: oracle, user: "${DB_USER}", password: "${DB_PASSWORD}", connectString: "${DB_CONNECT_STRING}", schema: OWNER }
```

License: Apache-2.0.
