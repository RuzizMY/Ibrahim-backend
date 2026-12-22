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

export { EVENT_INDEX } from '../../telemetry-store/index.js'

/**
 * `ibrahim-events` is older than its index template on some clusters (dynamic `text` +
 * `.keyword` mappings). The store knows that about the events signal and matches and
 * aggregates tolerantly; nothing here has to.
 */
const EVENTS: ReadTarget = { signal: 'events' }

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
  const payloadKeys = await sampledKeys(EVENTS, workspaceId, 'payload')
  return {
    items: [
      ...EVENT_FIELDS.map((name) => ({ name, type: name === '@timestamp' ? 'date' : 'string' })),
      ...payloadKeys.map((name) => ({ name, type: 'string', sampled: true })),
    ],
  }
}
