# Migrations and database connections

## How migrations run here

- `npm run db:generate` writes `drizzle/NNNN_name.sql` from `src/db/schema/*`; hand-written SQL goes in the same folder and journal.
- `npm run db:migrate` is `drizzle-kit migrate`. It runs by hand today; nothing runs it at boot. It connects with `MIGRATION_DATABASE_URL` (falling back to `DATABASE_URL` when unset) plus `?search_path=ibrahim,public` (`drizzle.config.ts`).
- drizzle-orm's migrator (`PgDialect.migrate`) runs every pending migration inside one transaction. Two consequences follow:
  - `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `ALTER TYPE ... ADD VALUE` (on old Postgres) and `VACUUM` fail inside it.
  - Every lock a migration takes is held until the last pending migration commits.
- Run migrations over a direct or session-mode connection (Supabase port 5432), not the transaction pooler. The pooler can drop the `search_path` startup parameter, and unqualified tables would then land in `public`.

### `MIGRATION_DATABASE_URL`

The app and the migrator may use different connections to the same database:

| Variable | Used by | Port |
|---|---|---|
| `DATABASE_URL` | the app's pools (`src/db/index.ts`) | 6543 (transaction pooler) or 5432 |
| `MIGRATION_DATABASE_URL` | `drizzle-kit` (`db:migrate`, `db:generate`) | **5432 only** (direct or session mode) |

When `DATABASE_URL` is on the transaction pooler (6543), set `MIGRATION_DATABASE_URL` to the session/direct URL of the same database. Leave it unset when `DATABASE_URL` is already on 5432; the migrator then falls back to `DATABASE_URL`. `drizzle.config.ts` prints a warning if the URL it resolves is on 6543. Run hand-built `CREATE INDEX CONCURRENTLY` statements (below) over the same 5432 connection.

```sh
# .env — the app on the transaction pooler, migrations on the session pooler
DATABASE_URL=postgresql://postgres.<ref>:<pw>@aws-0-<region>.pooler.supabase.com:6543/postgres
MIGRATION_DATABASE_URL=postgresql://postgres.<ref>:<pw>@aws-0-<region>.pooler.supabase.com:5432/postgres
```

## `npm run db:check`

`scripts/check-migrations.ts` lints every migration after the baseline (`BASELINE = 87`, the latest when the check was added). Older files already ran and are never rewritten. `--all` reports on everything without failing; `--since N` moves the baseline.

| Rule | Fails on | Do instead |
|---|---|---|
| `index-not-concurrent` | `CREATE INDEX` on a table this file did not create | Build it `CONCURRENTLY` by hand, then keep an `IF NOT EXISTS` copy here, marked as prebuilt (see below) |
| `concurrently-in-transaction` | `CONCURRENTLY` inside a drizzle migration | The same out-of-band procedure; it would fail at migrate time |
| `lock-timeout` | Locking an existing table with no `SET LOCAL lock_timeout` before it | Put `SET LOCAL lock_timeout = '5s';` at the top of the file |
| `add-column-not-null` | `ADD COLUMN ... NOT NULL` without `DEFAULT` | Add it nullable or with a constant default, backfill, then constrain |
| `volatile-default` | `ADD COLUMN ... DEFAULT gen_random_uuid()/random()/clock_timestamp()` | Add it with no default, backfill in batches, then `SET DEFAULT` |
| `set-not-null` | `ALTER COLUMN ... SET NOT NULL` | `ADD CONSTRAINT c CHECK (col IS NOT NULL) NOT VALID`, then `VALIDATE CONSTRAINT` in the next migration, then `SET NOT NULL` (no scan) |
| `alter-column-type` | `ALTER COLUMN ... TYPE` | Expand/contract with a new column |
| `constraint-not-valid` | `ADD CONSTRAINT` FK/CHECK or inline `REFERENCES` on an existing table without `NOT VALID` | Add it `NOT VALID`, then `VALIDATE CONSTRAINT` separately |
| `destructive` | `DROP TABLE`, `DROP COLUMN`, `RENAME` | The contract phase only, in a later release (see below) |

For a reviewed exception, put a comment in the statement's chunk:

- `-- check-migrations: allow <rule>` covers that statement.
- `-- check-migrations: allow-file <rule>` covers the whole file.
- `-- check-migrations: prebuilt-concurrently` (or `allow-file prebuilt-concurrently`) marks indexes built by hand beforehand.

## Indexes on live tables (CONCURRENTLY)

1. Write the migration with `CREATE INDEX IF NOT EXISTS ...` and the `prebuilt-concurrently` marker.
2. Before deploying, on a **direct/session** connection (not inside a transaction), run:
   ```sql
   SET lock_timeout = '5s';
   CREATE INDEX CONCURRENTLY IF NOT EXISTS <name> ON ibrahim.<table> (...);
   ```
3. Check it is valid: `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`. A failed concurrent build leaves an INVALID index. Remove it with `DROP INDEX CONCURRENTLY` and retry.
4. `npm run db:migrate`: the statement is now a no-op that only records the migration.

**Partitioned tables** cannot build an index on the parent concurrently:

1. `CREATE INDEX ... ON ONLY parent` (instant, invalid).
2. `CREATE INDEX CONCURRENTLY` on each partition.
3. `ALTER INDEX parent_idx ATTACH PARTITION part_idx` for each one. The parent index turns valid once every partition is attached.

## Expand / contract

A deploy is rolling: old and new code run against the same schema for a while, so every migration must work with both.

1. **Expand** (release N): add nullable columns, new tables, and new indexes (concurrently). Code writes both old and new shapes.
2. **Backfill** in batches (`UPDATE ... WHERE id IN (SELECT ... LIMIT 5000)`), outside the migration. A long backfill uses `withStatementTimeout()` (`src/db/index.ts`) or `SET LOCAL statement_timeout` for its own transaction.
3. **Switch** (release N+1): read from the new shape; add constraints `NOT VALID` and then `VALIDATE`.
4. **Contract** (release N+2, once nothing references the old shape): drop or rename with `allow destructive`.

## Timeouts

`src/db/index.ts` sets these as startup parameters on every pooled connection:

- `statement_timeout` = `DB_STATEMENT_TIMEOUT_MS`, default 30 s.
- `idle_in_transaction_session_timeout` = `DB_IDLE_IN_TX_TIMEOUT_MS`, default 60 s.

Work that legitimately runs longer raises the limit for its own transaction only:

```ts
await withStatementTimeout(5 * 60_000, async (tx) => { /* bulk delete */ })
```

The assistant retention sweep already does this. Never make a network call inside `db.transaction()`: the idle-in-transaction timeout kills the session if the call takes more than 60 s. Migrations connect through drizzle-kit, not this pool, so these limits do not apply to them; `lock_timeout` is the guard there.

## Connection pooling

Each Node process opens its own postgres-js pool. Its size comes from `PROCESS_ROLE` (set per app in `ecosystem.config.cjs`):

```
api      DB_POOL_MAX_API      ┐
worker   DB_POOL_MAX_WORKER   │ each falls back to DB_POOL_MAX (4)
ingest   DB_POOL_MAX_INGEST   │
runtime  DB_POOL_MAX_RUNTIME  ┘
```

The sum across processes, plus the Go ingest and telemetry workers, a migration and a psql session, must fit the pooler's client limit. Supabase's session pooler (5432) defaults to 15 clients and refuses the overflow (`EMAXCONNSESSION`).

**Transaction pooler** (Supabase port 6543, or PgBouncer `pool_mode=transaction`) multiplexes many clients over few server connections, which is the fix for the oversubscription. A `DATABASE_URL` on :6543 turns prepared statements off automatically (`prepare: false`); `DB_PREPARE=false` forces it for a PgBouncer on another port. Caveats:

- **Startup parameters may not reach the server connection.** These are `search_path`, `statement_timeout` and `idle_in_transaction_session_timeout`. Almost every table is unqualified and resolves through `search_path`. Set all three on the role once, using a direct connection:
  ```sql
  ALTER ROLE <db user> SET search_path = ibrahim, public;
  ALTER ROLE <db user> SET statement_timeout = '30s';
  ALTER ROLE <db user> SET idle_in_transaction_session_timeout = '60s';
  ```
  At boot, behind a transaction pooler, `verifySessionDefaults()` logs an error if `search_path` lacks `ibrahim` and a warning if `statement_timeout` is 0.
- **No session state between transactions.** The platform pool uses none:
  - No `SET` outside a transaction; `SET LOCAL` inside `db.transaction()` and `sql.begin()` is fine.
  - No `LISTEN/NOTIFY`; realtime uses Redis.
  - No advisory locks; scheduler locks are in Redis.
  - No named prepared statements once `prepare: false`.

  Keep it that way. Cursors (`.cursor()`) must stay inside `sql.begin()`.
- **Migrations and `CREATE INDEX CONCURRENTLY` stay on 5432** (direct or session). Set `MIGRATION_DATABASE_URL` for them (see above).
- User data-source pools (`src/modules/data-sources/pools.ts`) connect to customer databases and are not affected.
