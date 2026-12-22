-- docs/CLICKHOUSE.md §4.2 — spans, plus the trace lookup table that lets "open trace <id>" read a
-- [start, finish] window instead of scanning the whole retention. `timestamp` is the document's
-- `@timestamp` (the coerced instant a late span is filed under); `start_time` is the span's own
-- start, kept separately because the two differ exactly for late spans.
CREATE TABLE IF NOT EXISTS {{database}}.spans
(
  workspace_id    LowCardinality(String),
  timestamp       DateTime64(9, 'UTC')  CODEC(Delta, ZSTD(1)),
  start_time      DateTime64(9, 'UTC')  CODEC(Delta, ZSTD(1)),
  end_time        DateTime64(9, 'UTC')  CODEC(Delta, ZSTD(1)),
  id              UUID,
  trace_id        String                CODEC(ZSTD(1)),
  span_id         String                CODEC(ZSTD(1)),
  parent_span_id  String                CODEC(ZSTD(1)),
  service_name    LowCardinality(String),
  service_version LowCardinality(String),
  name            LowCardinality(String),
  kind            LowCardinality(String),
  status          LowCardinality(String),
  status_message  String                CODEC(ZSTD(3)),
  duration_ms     Float64               CODEC(Gorilla, ZSTD(1)),
  node_id         LowCardinality(String),
  app_id          LowCardinality(String),
  environment     LowCardinality(String),
  host_name       LowCardinality(String),
  container_name  LowCardinality(String),
  container_image LowCardinality(String),
  k8s_cluster     LowCardinality(String),
  k8s_namespace   LowCardinality(String),
  k8s_pod         String                CODEC(ZSTD(1)),
  k8s_container   LowCardinality(String),
  late            Bool,
  attributes      Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  events          String                CODEC(ZSTD(3)),
  extra           Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  retention_s     UInt32,

  INDEX idx_trace_id  trace_id              TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_id        id                    TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_pod       k8s_pod               TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_dur       duration_ms           TYPE minmax              GRANULARITY 1,
  INDEX idx_attr_keys mapKeys(attributes)   TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_attr_vals mapValues(attributes) TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_msg_text  status_message        TYPE text(tokenizer = splitByNonAlpha, preprocessor = lower(status_message)) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY (retention_s, toYYYYMMDD(timestamp))
ORDER BY (workspace_id, service_name, kind, name, timestamp)
TTL toDateTime(timestamp) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold',
    if(retention_s = 0, toDateTime('2106-01-01 00:00:00', 'UTC'), toDateTime(timestamp) + toIntervalSecond(retention_s))
SETTINGS ttl_only_drop_parts = 1, storage_policy = 'tiered', non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{database}}.trace_index
(
  workspace_id LowCardinality(String),
  trace_id     String,
  start        SimpleAggregateFunction(min, DateTime64(9, 'UTC')),
  finish       SimpleAggregateFunction(max, DateTime64(9, 'UTC')),
  retention_s  UInt32
)
ENGINE = AggregatingMergeTree
PARTITION BY (retention_s, toYYYYMMDD(start))
ORDER BY (workspace_id, trace_id)
TTL toDateTime(start) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold',
    if(retention_s = 0, toDateTime('2106-01-01 00:00:00', 'UTC'), toDateTime(start) + toIntervalSecond(retention_s))
SETTINGS ttl_only_drop_parts = 1, storage_policy = 'tiered';

-- the window reads `timestamp` (what the spans table is partitioned by), not `start_time`, so a
-- trace read inside [start, finish] prunes by the same column it filters on.
-- SQL SECURITY DEFINER: a view runs with the INSERTING user's rights by default, and the writer
-- may only INSERT — it cannot SELECT from spans, which the view must. The definer is the admin
-- that ran this migration (verified on 26.8.36.3; without it every span insert is refused).
CREATE MATERIALIZED VIEW IF NOT EXISTS {{database}}.trace_index_mv TO {{database}}.trace_index
DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT workspace_id, trace_id, min(timestamp) AS start, max(greatest(end_time, timestamp)) AS finish, any(retention_s) AS retention_s
FROM {{database}}.spans
GROUP BY workspace_id, trace_id;
