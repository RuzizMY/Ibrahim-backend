import { SniffingTransport, type TransportRequestOptions, type TransportRequestParams } from '@elastic/elasticsearch'
import { breakerFor, isDependencyFailure } from './breaker.js'

/**
 * Read paths only: search, multi-search, count, ES|QL, SQL, field caps. These are
 * what dashboards, explorers and the alert evaluator hammer, and what should fail
 * fast while the cluster is down. Writes (bulk, index, ILM setup) keep their own
 * retry/backoff semantics — the telemetry queue retries and dead-letters them, so a
 * breaker there would only turn one failure into a different one.
 */
const READ_PATH = /\/(_search|_msearch|_count|_query|_sql|_field_caps|_async_search)(\/|\?|$)/

export const ES_BREAKER = 'elasticsearch:read'

/** Transport that runs read requests through the `elasticsearch:read` breaker. */
export class BreakerTransport extends SniffingTransport {
  // one implementation for the overloads the base class declares
  override async request(params: TransportRequestParams, options?: TransportRequestOptions): Promise<any> {
    if (!READ_PATH.test(params.path)) return super.request(params, options)
    const breaker = breakerFor(ES_BREAKER, {
      failureThreshold: 5,
      cooldownMs: 15_000,
      // a 400 is a bad query, a 404 a missing index — answers, not an outage
      isFailure: isDependencyFailure,
    })
    return breaker.exec(() => super.request(params, options))
  }
}
