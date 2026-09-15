import { esClient } from '../../events/index.js'
import { esTransport } from './query-guard.js'
import { facetsIndex, histogramIndex, sampledKeys, searchIndex, type ReadTarget } from './search.js'
import type { LogSearchInput } from './schemas.js'

/**
 * DATADOG_IMPLT_2 O7 — the events explorer's read side, over `ibrahim-events`.
 *
 * Nothing new is stored: every engine has written `{ @timestamp, workspaceId, kind,
 * resourceType, resourceId, actor, payload }` here since §21, and O7 adds the agent
 * lifecycle kinds (`infra/agent-events.ts`). What was missing was a way to READ them other
 * than one resource's timeline at a time. It runs through the same runners as `/logs`, so
 * the filter builder, sort rules, histogram shape and time guard are one implementation.
 *
 * The query bar searches the identity fields, not `payload`: payload is dynamically mapped
 * per kind, so a bare word could meet a date in one kind and a number in another. Payload
 * keys are still offered as filter fields, sampled from recent documents.
 */

export const EVENT_INDEX = 'ibrahim-events'

/**
 * `ibrahim-events` is older than its index template on some clusters: an index created by the
 * first `emitEvent` before `bootstrapEventStore()` ran got dynamic mappings — `text` with a
 * `.keyword` subfield — and keeps them for life. Every shipped reader of this store already
 * copes (`exactFilter`); the explorer does too. Field caps are cached briefly per field, since
 * a mapping does not change under a running index.
 */
const ALIAS_TTL_MS = 60_000
const aliasCache = new Map<string, { value: string; at: number }>()

async function resolveEventFields(fields: string[]): Promise<(field: string) => string> {
  const now = Date.now()
  const unknown = [...new Set(fields)].filter((f) => {
    const hit = aliasCache.get(f)
    return f !== '@timestamp' && !(hit && now - hit.at < ALIAS_TTL_MS)
  })
  if (unknown.length > 0) {
    try {
      const res = await esClient.fieldCaps(
        { index: EVENT_INDEX, fields: unknown.flatMap((f) => [f, `${f}.keyword`]), ignore_unavailable: true },
        esTransport(),
      )
      for (const f of unknown) {
        const caps = res.fields[f] ?? {}
        const keyword = res.fields[`${f}.keyword`] ?? {}
        aliasCache.set(f, { value: 'text' in caps && 'keyword' in keyword ? `${f}.keyword` : f, at: now })
      }
    } catch {
      // unresolvable → the names as given; an aggregation on a text field then fails loudly
    }
  }
  return (field) => aliasCache.get(field)?.value ?? field
}

const EVENTS: ReadTarget = {
  index: EVENT_INDEX,
  textFields: ['kind', 'resourceType', 'resourceId', 'actor'],
  tolerant: { resolve: resolveEventFields },
}

const EVENT_FIELDS = ['@timestamp', 'kind', 'resourceType', 'resourceId', 'actor'] as const

export const EVENT_FACET_FIELDS = ['kind', 'resourceType', 'actor'] as const

export const searchEvents = (workspaceId: string, input: LogSearchInput) => searchIndex(EVENTS, workspaceId, input)

export const eventHistogram = (workspaceId: string, input: LogSearchInput & { interval: string }) =>
  histogramIndex(EVENTS, workspaceId, input)

export const eventFacets = (workspaceId: string, input: LogSearchInput, size = 10) =>
  facetsIndex(EVENTS, EVENT_FACET_FIELDS, workspaceId, input, size)

export async function eventFields(
  workspaceId: string,
): Promise<{ items: Array<{ name: string; type: string; sampled?: boolean }> }> {
  const payloadKeys = await sampledKeys(EVENT_INDEX, workspaceId, 'payload', true)
  return {
    items: [
      ...EVENT_FIELDS.map((name) => ({ name, type: name === '@timestamp' ? 'date' : 'string' })),
      ...payloadKeys.map((name) => ({ name, type: 'string', sampled: true })),
    ],
  }
}
