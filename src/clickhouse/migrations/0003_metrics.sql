-- docs/CLICKHOUSE.md §4.3 — metric points. Two shapes share this table, exactly as they share
-- `ibrahim-metrics` today: scraped/OTLP points (`serviceId · metric · value · labels`) and the
-- platform's own event-shaped points (`kind · resourceType · resourceId` plus arbitrary
-- top-level fields — `durationMs`, `status`, `cacheHit`, `service.name` …) that model stats, the
-- assistant and the API builder aggregate on read. Those fields have no column, so they land in
-- `extra` (every leaf, stringified — the ES `flattened` rule) and, when numeric, ALSO in
-- `extra_num`, so `avg(durationMs)` needs no string parse. `value` is Nullable because an
-- event-shaped point has none and ES's avg/sum skip a missing field rather than counting 0.
CREATE TABLE IF NOT EXISTS {{database}}.metrics
(
  workspace_id  LowCardinality(String),
  timestamp     DateTime64(3, 'UTC')  CODEC(DoubleDelta, ZSTD(1)),
  id            UUID,
  service_id    LowCardinality(String),
  metric        LowCardinality(String),
  value         Nullable(Float64)     CODEC(Gorilla, ZSTD(1)),
  kind          LowCardinality(String),
  resource_type LowCardinality(String),
  resource_id   String                CODEC(ZSTD(1)),
  actor         LowCardinality(String),
  labels        Map(LowCardinality(String), String)  CODEC(ZSTD(1)),
  extra         Map(LowCardinality(String), String)  CODEC(ZSTD(1)),
  extra_num     Map(LowCardinality(String), Float64) CODEC(ZSTD(1)),
  retention_s   UInt32,

  INDEX idx_label_keys mapKeys(labels)   TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX idx_label_vals mapValues(labels) TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX idx_kind       kind              TYPE set(256)           GRANULARITY 4,
  INDEX idx_resource   resource_id       TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY (retention_s, toYYYYMMDD(timestamp))
ORDER BY (workspace_id, service_id, metric, timestamp)
TTL toDateTime(timestamp) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold',
    if(retention_s = 0, toDateTime('2106-01-01 00:00:00', 'UTC'), toDateTime(timestamp) + toIntervalSecond(retention_s))
SETTINGS ttl_only_drop_parts = 1, storage_policy = 'tiered', non_replicated_deduplication_window = 1000;
