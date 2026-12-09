# @asksafe/db-snowflake

Snowflake adapter for AskSafe. Each query runs in a transaction that is rolled back, with
`STATEMENT_TIMEOUT_IN_SECONDS` set to the time limit, cancellation, streamed rows (at most the row limit + 1)
and compile-only checks (`describeOnly`).

```yaml
# asksafe.yaml
database: { kind: snowflake, url: "${DATABASE_URL}" }
# DATABASE_URL=snowflake://ASKSAFE_READER:secret@ORG-ACCOUNT/SALES_DB/PUBLIC?warehouse=WH&role=ASKSAFE_READ
```

Use a role with USAGE and SELECT only. Key-pair sign-in: `?privateKeyPath=/path/key.p8`. See
[Databases](../../docs/databases.md). License: Apache-2.0.
