# Databases

AskSafe works with any database that has an adapter. It reads the database's own catalogue (tables, columns, keys),
so `asksafe init` drafts a vocabulary for a database it has never seen, and the AI writes SQL for that schema.

| Kind        | Package                    | Notes                                                                                         |
| ----------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| `sqlite`    | built into `@asksafe/core` | Opened read-only; each query runs in a separate process that is stopped on timeout             |
| `postgres`  | `@asksafe/db-postgres`     | `BEGIN READ ONLY` + `statement_timeout`, cursor reads, `pg_cancel_backend`                     |
| `mysql`     | `@asksafe/db-mysql`        | MySQL 8 and MariaDB: `START TRANSACTION READ ONLY`, time limit, streamed rows, `KILL QUERY`    |
| `sqlserver` | `@asksafe/db-sqlserver`    | SQL Server 2017+ and Azure SQL: transaction always rolled back, time limit, streamed rows, cancel |
| `oracle`    | `@asksafe/db-oracle`       | Thin mode (no Instant Client), `SET TRANSACTION READ ONLY`, call timeout, `break()`            |

The `asksafe` CLI includes the PostgreSQL adapter and installs the MySQL, SQL Server and Oracle adapters as
optional dependencies. Other databases need an adapter (see the end of this page).

```bash
# Any database: point AskSafe at it and let it draft the vocabulary from the catalogue
export DATABASE_URL=mysql://reader:secret@db.example.com:3306/sales
asksafe init my-project --db mysql --id sales --name "Sales Assistant"
cd my-project && asksafe validate && asksafe ask "How many orders did we get last month?"
```

| Database   | `DATABASE_URL` example                                                                     |
| ---------- | ------------------------------------------------------------------------------------------ |
| PostgreSQL | `postgres://reader:secret@host:5432/sales?sslmode=require`                                 |
| MySQL      | `mysql://reader:secret@host:3306/sales?ssl={"rejectUnauthorized":true}`                     |
| SQL Server | `sqlserver://reader:secret@host:1433/sales?encrypt=true` or an ADO connection string        |
| Oracle     | `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING=host:1521/service`                            |

## Always use a read-only account

AskSafe never writes, but the database should enforce that too.

**PostgreSQL**

```sql
CREATE ROLE asksafe_reader LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE sales TO asksafe_reader;
GRANT USAGE ON SCHEMA sales TO asksafe_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA sales TO asksafe_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA sales GRANT SELECT ON TABLES TO asksafe_reader;
ALTER ROLE asksafe_reader SET default_transaction_read_only = on;
```

Set `database.schema` in `asksafe.yaml`; AskSafe pins the connection's `search_path` to it. Prefer reporting
views shaped for business users, on a replica.

**MySQL / MariaDB** — this matters more than elsewhere: MySQL runs DDL (`CREATE`, `DROP`, …) even inside a
read-only transaction, so the account must only have `SELECT`. The SQL guard refuses DDL, but the account is
the second line of defence.

```sql
CREATE USER 'asksafe_reader'@'%' IDENTIFIED BY '…';
GRANT SELECT ON sales.* TO 'asksafe_reader'@'%';
```

Table names are case-sensitive on most MySQL servers, so AskSafe keeps them exactly as stored and the guard
refuses a query that spells a table differently (row security depends on it). Sessions use ANSI SQL mode with
`NO_BACKSLASH_ESCAPES`, so the guard reads strings exactly as the server does. MySQL 8 accounts using
`caching_sha2_password` need TLS (`?ssl=…`) or, on a trusted network only, `?allowPublicKeyRetrieval=true`.

**SQL Server / Azure SQL** — there is no read-only transaction mode, so the login must only read. Queries name
tables without a schema, which SQL Server resolves through the user's default schema; AskSafe refuses to start if
that is not the configured `schema` (default `dbo`).

```sql
CREATE LOGIN asksafe_reader WITH PASSWORD = '…';
-- in the database:
CREATE USER asksafe_reader FOR LOGIN asksafe_reader WITH DEFAULT_SCHEMA = sales;
GRANT SELECT ON SCHEMA::sales TO asksafe_reader;
```

**Oracle**: a user with `CREATE SESSION` and `SELECT` on the reporting views only; set `schema` to the owner.

**SQLite**: the file is opened read-only.

## Try another database with the demo data

Each adapter can copy a SQLite database (such as the demo's) into a test database:

```js
import { importSqliteIntoPostgres } from "@asksafe/db-postgres";
import { importSqliteIntoMysql } from "@asksafe/db-mysql";
import { importSqliteIntoSqlServer } from "@asksafe/db-sqlserver";
await importSqliteIntoPostgres("my-demo/.asksafe/sales.db", "postgres://admin@localhost/test", { schema: "sales", replace: true });
await importSqliteIntoMysql("my-demo/.asksafe/sales.db", "mysql://root:pw@localhost:3306/sales", { replace: true });
await importSqliteIntoSqlServer("my-demo/.asksafe/sales.db", "sqlserver://sa:pw@localhost:1433/test?trustServerCertificate=true", { schema: "sales", replace: true });
```

The demo pack's vocabulary has versions for every dialect, and its golden questions include PostgreSQL and
MySQL versions, so `asksafe eval --reference-only` passes on those. SQL Server needs `sqlserver:` versions of
the golden questions that use `LIMIT`.

## Writing an adapter

An adapter implements the `DataSource` interface from `@asksafe/core` and registers a kind:

```ts
import { registerDataSource, type DataSource } from "@asksafe/core";

class MyDataSource implements DataSource {
  readonly dialect = "postgres";      // which SQL rules the AI follows: sqlite | postgres | mysql | sqlserver | oracle
  readonly description = "MyDB (host)";
  readonly baseQualifier = "public";  // schema of the physical tables (used by row security)
  async lookup(sql, params) { … }     // trusted queries with :named parameters (entitlements)
  async listTables() { … }
  async describeTable(table) { … }    // columns, primary keys, foreign keys
  async sampleValues(table, column, limit) { … }
  async compile(sql) { … }            // syntax check without returning rows
  async execute(sql, { maxRows, timeoutMs, signal }) { … }   // READ-ONLY, honour timeout and cancel
  async ping() { … }
  async close() { … }
}

registerDataSource("mydb", async (db, config) => new MyDataSource(db));
```

Publish it as `@asksafe/db-mydb` (loaded automatically for `kind: mydb`) or list it under `plugins:` in
`asksafe.yaml`. Run the shared golden questions against it, as the PostgreSQL adapter's tests do.
