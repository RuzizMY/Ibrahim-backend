import { z } from 'zod'
import { config } from '../../config.js'
import { searchEvents as searchEventDocs } from '../telemetry/events.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * DATADOG_IMPLT_2 O7 × PLAN_9 — the platform's own event store, in the model's hands
 * (`docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 1).
 *
 * This is the tool that turns a symptom into a cause. Every engine has written
 * `{ @timestamp, workspaceId, kind, resourceType, resourceId, actor, payload }` to
 * `ibrahim-events` since §21 — deployments, alert transitions, audit entries, and since
 * O7 the agent lifecycle — and until now nothing the assistant could call read any of it.
 * `listNodes` could say "offline, last seen two hours ago" and stop, which is the symptom
 * restated: `node.host_reboot` at 03:12 followed by `node.agent_connected` at 03:14 is a
 * reboot, a lone `node.agent_disconnected` is the agent process or the network, and those
 * are three different incidents that `lastSeenAt` renders identically.
 *
 * It reads through `telemetry/events.ts`, so the workspace filter, the filter builder and
 * the tolerant field resolution (an index older than its template maps identity fields as
 * `text` + `.keyword`) are the explorer's one implementation, not a copy.
 *
 * The query bar searches the identity fields only, never `payload`: payload is dynamically
 * mapped per kind, so a bare word could meet a date in one kind and a number in another.
 * Payload is *returned* in full — it is where the reboot time, the collector error and the
 * rollback reason live — and the executor's byte budget clamps it like any other result.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 25): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

/**
 * The domains, for the description. Naming them is worth the prompt bytes: a model that
 * does not know `node.host_reboot` exists asks `searchLogs` for "reboot" and finds nothing,
 * because a reboot is the reason the logs stop rather than a line in them.
 */
const KIND_HINT =
  'node.agent_connected, node.agent_disconnected, node.host_reboot, node.container_started, node.container_stopped, ' +
  'node.collector_config_applied, node.collector_config_failed, plus deployment.*, alert.*, workflow.*, audit.* and telemetry.*'

const searchEventsInput = z.object({
  q: z.string().max(1_000).optional(),
  kind: z.string().max(400).optional(),
  kindPrefix: z.string().max(80).optional(),
  resourceType: z.string().max(80).optional(),
  resourceId: z.string().max(200).optional(),
  actor: z.string().max(200).optional(),
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
  limit: limitSchema,
})

const searchEvents: AssistantTool<z.infer<typeof searchEventsInput>> = {
  name: 'searchEvents',
  description:
    'Search the platform event store — what Ibrahim itself did and observed, newest first: agents connecting and ' +
    'disconnecting, hosts rebooting, containers starting and stopping, collector configuration applied or failing, ' +
    'deployments, alert state changes and audit entries. ' +
    `Kinds look like ${KIND_HINT}. ` +
    'This is the tool for "what happened to this host/at this time" — logs are what a program printed, events are what ' +
    'the platform recorded. Narrow to one subject with resourceType + resourceId (e.g. resourceType "node" and the node id).',
  risk: 'read',
  input: searchEventsInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'free text over kind, resourceType, resourceId and actor — never the payload' },
    kind: { type: 'string', description: 'one exact kind, or several comma-separated, e.g. "node.host_reboot,node.agent_disconnected"' },
    kindPrefix: { type: 'string', description: 'match a family of kinds by substring, e.g. "node." or "deployment."' },
    resourceType: { type: 'string', description: 'what the event is about: node, application, alert, workflow, deployment, …' },
    resourceId: { type: 'string', description: 'the id of that resource — use with resourceType to get one subject\'s history' },
    actor: { type: 'string', description: 'who or what caused it (a user id, or a system component)' },
    from: { type: 'string', description: 'start of the window: "now-24h", "now-7d" or an ISO instant (default now-24h)' },
    to: { type: 'string', description: 'end of the window; defaults to now' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
      description: 'how many events to return (default 25)',
    },
  }),
  async run(ctx: ToolContext, input) {
    const filters = [
      // a comma-separated `kind` is an `in`, so "did it reboot or did the agent die" is one call
      ...(input.kind
        ? [{ field: 'kind', op: input.kind.includes(',') ? ('in' as const) : ('eq' as const), value: input.kind }]
        : []),
      ...(input.kindPrefix ? [{ field: 'kind', op: 'like' as const, value: input.kindPrefix }] : []),
      ...(input.resourceType ? [{ field: 'resourceType', op: 'eq' as const, value: input.resourceType }] : []),
      ...(input.resourceId ? [{ field: 'resourceId', op: 'eq' as const, value: input.resourceId }] : []),
      ...(input.actor ? [{ field: 'actor', op: 'eq' as const, value: input.actor }] : []),
    ]
    const result = await searchEventDocs(ctx.workspaceId, {
      q: input.q,
      filters,
      sorts: [],
      // the explorer's guard refuses an unbounded range; a tool must not be the way around it,
      // so the default is a window rather than "everything"
      from: input.from ?? 'now-24h',
      to: input.to,
      offset: 0,
      limit: clampLimit(input.limit),
    })
    return {
      total: result.total,
      ...(result.partial ? { partial: true, note: 'Elasticsearch answered partially — this may not be every event in the window.' } : {}),
      items: result.items.map((hit) => {
        const doc = hit.source as Record<string, unknown>
        return {
          time: doc['@timestamp'],
          kind: doc.kind,
          resourceType: doc.resourceType ?? null,
          resourceId: doc.resourceId ?? null,
          actor: doc.actor ?? null,
          // the payload is the whole point for the agent kinds: the boot time that moved,
          // the collector's own error, the rollout's `rolled_back:` reason
          payload: doc.payload ?? null,
        }
      }),
      ...(result.items.length === 0
        ? { note: 'No events were recorded in this window. That is not the same as nothing having happened — an event exists only where an engine wrote one.' }
        : {}),
    }
  },
  cite: (input, output) => {
    const items = (output as { items: Array<{ kind: unknown; time: unknown }> }).items ?? []
    if (items.length === 0) return []
    const scope = input.resourceId ? ` for ${input.resourceType ?? 'resource'} ${input.resourceId}` : ''
    return [
      {
        kind: 'audit',
        label: `${items.length} platform event${items.length === 1 ? '' : 's'}${scope}`,
        href: '/events',
        excerpt: `${String(items[0]!.kind ?? '')} at ${String(items[0]!.time ?? '')}`,
      },
    ]
  },
}

export const ASSISTANT_EVENT_TOOLS: AssistantTool<never>[] = [searchEvents] as unknown as AssistantTool<never>[]
