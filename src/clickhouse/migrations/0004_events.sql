-- docs/CLICKHOUSE.md §4.4 — platform events. `payload` is JSON TEXT on purpose: payloads differ
-- per kind, and a typed column would let one kind's shape decide another's.
CREATE TABLE IF NOT EXISTS {{database}}.events
(
  workspace_id  LowCardinality(String),
  timestamp     DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
  id            UUID,
  kind          LowCardinality(String),
  resource_type LowCardinality(String),
  resource_id   String               CODEC(ZSTD(1)),
  actor         LowCardinality(String),
  payload       String               CODEC(ZSTD(3)),
  extra         Map(LowCardinality(String), String) CODEC(ZSTD(1)),
  retention_s   UInt32,

  INDEX idx_resource resource_id TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX idx_id       id          TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_payload  payload     TYPE text(tokenizer = splitByNonAlpha, preprocessor = lower(payload)) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY (retention_s, toYYYYMMDD(timestamp))
ORDER BY (workspace_id, resource_type, kind, timestamp)
TTL toDateTime(timestamp) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold',
    if(retention_s = 0, toDateTime('2106-01-01 00:00:00', 'UTC'), toDateTime(timestamp) + toIntervalSecond(retention_s))
SETTINGS ttl_only_drop_parts = 1, storage_policy = 'tiered', non_replicated_deduplication_window = 1000;
