-- docs/CLICKHOUSE.md §4.1 — platform logs. One table for every retention tier: `retention_s` is
-- stamped at insert (0 = keep forever) and is part of the partition key, so the delete TTL drops
-- whole parts. Every part moves to the S3 `cold` volume after CLICKHOUSE_COLD_AFTER (§8.2).
-- `extra` holds top-level document fields no column names (expected empty for logs; it exists so
-- nothing a writer adds is silently lost — §12 C3 note).
CREATE TABLE IF NOT EXISTS {{database}}.logs
(
  workspace_id      LowCardinality(String),
  timestamp         DateTime64(9, 'UTC')            CODEC(Delta, ZSTD(1)),
  id                UUID,
  node_id           LowCardinality(String),
  app_id            LowCardinality(String),
  environment       LowCardinality(String),
  service_name      LowCardinality(String),
  service_version   LowCardinality(String),
  severity          LowCardinality(String),
  body              String                          CODEC(ZSTD(3)),
  source            LowCardinality(String),
  source_id         LowCardinality(String),
  source_path       String                          CODEC(ZSTD(1)),
  trace_id          String                          CODEC(ZSTD(1)),
  span_id           String                          CODEC(ZSTD(1)),
  host_name         LowCardinality(String),
  container_name    LowCardinality(String),
  container_image   LowCardinality(String),
  k8s_cluster       LowCardinality(String),
  k8s_namespace     LowCardinality(String),
  k8s_pod           String                          CODEC(ZSTD(1)),
  k8s_container     LowCardinality(String),
  late              Bool,
  attributes        Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  extra             Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  retention_s       UInt32,

  INDEX idx_body_text  body                  TYPE text(tokenizer = splitByNonAlpha, preprocessor = lower(body)) GRANULARITY 1,
  INDEX idx_trace_id   trace_id              TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_id         id                    TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_pod        k8s_pod               TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_attr_keys  mapKeys(attributes)   TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_attr_vals  mapValues(attributes) TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_ts         timestamp             TYPE minmax              GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY (retention_s, toYYYYMMDD(timestamp))
ORDER BY (workspace_id, service_name, severity, timestamp)
TTL toDateTime(timestamp) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold',
    if(retention_s = 0, toDateTime('2106-01-01 00:00:00', 'UTC'), toDateTime(timestamp) + toIntervalSecond(retention_s))
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, storage_policy = 'tiered',
         non_replicated_deduplication_window = 1000;
