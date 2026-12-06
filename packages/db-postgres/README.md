# @asksafe/db-postgres

PostgreSQL adapter for AskSafe. Every query runs in `BEGIN READ ONLY` with a `statement_timeout`, rows are read
through a cursor, cancellation uses `pg_cancel_backend`, and the `search_path` is pinned to the configured schema.

```yaml
# asksafe.yaml
database: { kind: postgres, url: "${DATABASE_URL}", schema: sales }
```

Also exports `importSqliteIntoPostgres(sqliteFile, url, { schema, replace })` for trying AskSafe on PostgreSQL
with demo data. Use a read-only role ([docs](../../docs/databases.md)). License: Apache-2.0.
