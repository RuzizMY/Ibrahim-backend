import { config } from '../../config.js'

/**
 * DATADOG_IMPLT_2 O7 — the Elasticsearch half of the query guard: a body timeout (ES stops and
 * answers with what it has, `timed_out: true`) and a transport timeout a little longer, so a
 * cluster that never answers at all still releases the request. ClickHouse's equivalent is
 * `max_execution_time` + `timeout_overflow_mode='break'` (§8.3).
 */
export const esTimeout = (): string => `${config.TELEMETRY_QUERY_TIMEOUT_MS}ms`
export const esTransport = (): { requestTimeout: number } => ({
  requestTimeout: config.TELEMETRY_QUERY_TIMEOUT_MS + 5_000,
})
