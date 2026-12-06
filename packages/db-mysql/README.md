# @asksafe/db-mysql

MySQL 8 and MariaDB 10.6+ adapter for AskSafe. Every query runs in `START TRANSACTION READ ONLY` with a
server-side time limit, rows are streamed (never more than the row limit + 1), cancellation uses `KILL QUERY`,
and each session uses ANSI SQL mode with `NO_BACKSLASH_ESCAPES` so the SQL guard reads strings exactly as the
server does.

```yaml
# asksafe.yaml
database: { kind: mysql, url: "${DATABASE_URL}" } # mysql://reader:secret@host:3306/sales
```

Also exports `importSqliteIntoMysql(sqliteFile, url, { database, replace })` for trying AskSafe on MySQL with
demo data. Use an account with SELECT only ([docs](../../docs/databases.md)). License: Apache-2.0.
