import { Client } from '@elastic/elasticsearch'
import { config } from '../../config.js'
import { BreakerTransport } from '../../lib/es-breaker.js'

/**
 * The platform's own Elasticsearch — the store behind `ibrahim-logs` / `-traces` / `-metrics` /
 * `-events` and the run archives. docs/CLICKHOUSE.md C1: this is the ONE place it is
 * constructed, and only `src/telemetry-store/es/*` may import it. A customer's cluster is a
 * different object built per data source by `query-proxy`; it never goes through here.
 *
 * Read requests (search/count/esql…) go through a circuit breaker — see lib/es-breaker.ts.
 */
export const esClient = new Client({ node: config.ES_URL, Transport: BreakerTransport })

/**
 * Exact-match filter over an event-store field, tolerant of how it got mapped.
 *
 * Our own templates map these as `keyword`, but a field that arrived only through
 * dynamic mapping is `text` with a `.keyword` subfield — so both spellings are
 * tried and the one that does not exist simply never matches.
 */
export const exactFilter = (field: string, value: string | string[]): Record<string, unknown> => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) =>
      Array.isArray(value) ? { terms: { [f]: value } } : { term: { [f]: value } },
    ),
    minimum_should_match: 1,
  },
})
