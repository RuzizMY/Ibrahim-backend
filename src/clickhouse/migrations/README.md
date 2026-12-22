# ClickHouse migrations

Schema for the platform telemetry store (`docs/CLICKHOUSE.md`). Applied at boot by
`bootstrapTelemetryStore()` (`src/clickhouse/bootstrap.ts`) and recorded in
`<CLICKHOUSE_DATABASE>._schema_migrations`. Drizzle owns Postgres only and never touches these files.

Rules, enforced by `src/clickhouse/migrate.ts`:

- The file name is `NNNN_name.sql` (`0001_logs.sql`). Files are applied in order.
- A file may hold several `;`-separated statements.
- **Every statement is idempotent.** `CREATE … IF NOT EXISTS` and `ALTER … ADD COLUMN|INDEX IF NOT EXISTS` are
  required. Several processes boot at once, and none of them holds a lock.
- **Destructive statements are refused at boot:** drop, truncate, delete, update, rename, detach, modify and
  `OR REPLACE`. Run them by hand through the runner with `allowDestructive` as a planned, reviewed operation.
- **Never edit an applied file.** A changed checksum refuses to boot. Add a new migration instead.
- Write `{{database}}` for the database name. Write `{{cold_after}}` for `CLICKHOUSE_COLD_AFTER` in
  seconds (the hot → S3 cold move, §8.2).
- Every telemetry table uses `SETTINGS storage_policy = 'tiered'` and a
  `TTL … + toIntervalSecond({{cold_after}}) TO VOLUME 'cold'` clause (decision §13.2).

C3 added `0001_logs` · `0002_spans` (+ `trace_index` and its MV) · `0003_metrics` · `0004_events`.
