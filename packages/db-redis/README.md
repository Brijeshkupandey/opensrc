# @asksafe/db-redis

Redis adapter for AskSafe (Redis 6.2+; RedisJSON with Redis 8 or Redis Stack). Redis has no SQL, so the adapter
maps keys to tables (`customer:42` → `CUSTOMER`) in a `redis-tables.yaml` file, reads the mapped keys with
read-only commands only (`SCAN`, `TYPE`, `HGETALL`, `GET`, `JSON.GET`) into a private SQLite snapshot, and
answers questions from it. The SQL guard, row security, masking and audit work as for SQLite; the AI never
sends a Redis command.

```bash
export DATABASE_URL=redis://asksafe_reader:secret@localhost:6379/0
asksafe init my-project --db redis --id shop --name "Shop Assistant"   # drafts redis-tables.yaml from the keys
```

```yaml
# asksafe.yaml
database: { kind: redis, url: "${DATABASE_URL}", path: ./redis-tables.yaml }
```

Use an ACL user that may only read: `ACL SETUSER asksafe_reader on >… ~* &* -@all +@read +@connection -@dangerous`.
Also exports `draftMapping`, `importSqliteIntoRedis` (demo data) and the mapping helpers.
See [Databases](../../docs/databases.md#redis). License: Apache-2.0.
