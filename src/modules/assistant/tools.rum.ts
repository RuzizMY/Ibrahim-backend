import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { errors } from '../../lib/errors.js'
import {
  rumOverview,
  rumSession,
  rumSessions,
  rumStoreAvailable,
  type RumReadScope,
} from '../../telemetry-store/index.js'
import { loadApplication, type ApplicationRow } from '../applications/service.js'
import { checkTimeRange } from '../telemetry/query-guard.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * docs/ANALYTICS.md R5 (§7.12) — three READ tools over real-user monitoring: find sessions,
 * read one session's timeline, read an application's Web Vitals and error rate.
 *
 * The data is already scrubbed at ingest (query values off the allow-list dropped, id/email/
 * token path segments templated, emails/JWTs/cards replaced), and these tools add a second
 * floor: no `props` (arbitrary customer JSON), no stack traces past their first lines, and
 * NO replay — §7.12 says the model gets no replay access, and nothing here can name one.
 * The O7 range ceiling applies (`checkTimeRange('rum')`), defaulting to the last 24 hours
 * rather than omitting a window.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number => Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)
const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function resolveApp(ctx: ToolContext, ref: string): Promise<ApplicationRow> {
  const [bySlug] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.slug, ref), eq(applications.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (bySlug) return bySlug
  if (UUID_RE.test(ref)) return loadApplication(ctx.workspaceId, ref)
  throw errors.notFound('application', ref)
}

const common = {
  app: { type: 'string', description: 'application slug or id' },
  from: { type: 'string', description: 'start of the window: "now-1h", "now-24h" (default) or an ISO instant; at most 30 days' },
  to: { type: 'string', description: 'end of the window; defaults to now' },
  env: { type: 'string', description: "RUM environment as the snippet stamped it (data-env), e.g. 'production'" },
  version: { type: 'string', description: 'RUM app version as the snippet stamped it (data-version)' },
}
const commonInput = {
  app: z.string().min(1).max(200),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  env: z.string().max(64).optional(),
  version: z.string().max(128).optional(),
}

async function scopeOf(ctx: ToolContext, input: z.infer<z.ZodObject<typeof commonInput>>): Promise<{ app: ApplicationRow; scope: RumReadScope }> {
  const app = await resolveApp(ctx, input.app)
  if (!rumStoreAvailable()) throw errors.badRequest('rum_store_unavailable', 'Real-user monitoring needs the platform Elasticsearch')
  const bounds = checkTimeRange('rum', { from: input.from ?? 'now-24h', ...(input.to ? { to: input.to } : {}) }, 'required')!
  return {
    app,
    scope: {
      workspaceId: ctx.workspaceId,
      appId: app.id,
      fromMs: bounds.fromMs,
      toMs: bounds.toMs,
      ...(input.env ? { env: input.env } : {}),
      ...(input.version ? { version: input.version } : {}),
    },
  }
}

const cite = (app: { id: string; name: string }, path: string, label?: string) => [
  { kind: 'document' as const, label: label ?? `${app.name} · real users`, href: `/apps/${app.id}/rum/${path}`, resourceId: app.id },
]

/** first lines of a stack — enough to name the frame, not a page of minified source */
const shortStack = (stack: string | undefined): string | undefined => (stack ? stack.split('\n').slice(0, 4).join('\n') : undefined)

// ---- searchRumSessions --------------------------------------------------------------------

const searchInput = z.object({
  ...commonInput,
  hasError: z.boolean().optional(),
  slowLcp: z.boolean().optional(),
  userId: z.string().max(128).optional(),
  path: z.string().max(1024).optional(),
  limit: limitSchema,
})

const searchRumSessions: AssistantTool<z.infer<typeof searchInput>> = {
  name: 'searchRumSessions',
  description:
    "Find real-user browser sessions of one application (newest first): who hit an error, who had a slow page load, a named user's sessions (identify() id), or sessions that visited a page. Each row: start, duration, views, errors, version, device/browser/country, entry page, worst LCP.",
  risk: 'read',
  input: searchInput,
  parameters: objectSchema(
    {
      ...common,
      hasError: { type: 'boolean', description: 'only sessions that saw a JavaScript error' },
      slowLcp: { type: 'boolean', description: 'only sessions with a poor LCP (≥ 4 s)' },
      userId: { type: 'string', description: 'the id the app passed to Rum.identify()' },
      path: { type: 'string', description: "a page path as stored (templated, e.g. '/orders/:id')" },
      limit: { type: 'integer', minimum: 1, maximum: config.ASSISTANT_MAX_TOOL_RESULTS, description: 'how many sessions (default 20)' },
    },
    ['app'],
  ),
  async run(ctx, input) {
    const { app, scope } = await scopeOf(ctx, input)
    const res = await rumSessions(
      scope,
      {
        ...(input.hasError ? { hasError: true } : {}),
        ...(input.slowLcp ? { slowLcp: true } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.path ? { path: input.path } : {}),
      },
      clampLimit(input.limit),
    )
    return {
      application: { id: app.id, name: app.name },
      window: { from: new Date(scope.fromMs).toISOString(), to: new Date(scope.toMs).toISOString() },
      partial: res.partial,
      items: res.items.map(({ replaySegments: _replay, ...row }) => row),
    }
  },
  cite: (_input, output) => {
    const o = output as { application?: { id: string; name: string } }
    return o.application ? cite(o.application, 'sessions') : []
  },
}

// ---- getRumSession -------------------------------------------------------------------------

const sessionInput = z.object({
  ...commonInput,
  sessionId: z.string().min(8).max(64).regex(/^[A-Za-z0-9-]+$/),
  limit: limitSchema,
})

const getRumSession: AssistantTool<z.infer<typeof sessionInput>> = {
  name: 'getRumSession',
  description:
    "One real-user session's timeline in order: page views, actions, errors (message + first stack lines), Web Vitals, slow or failed requests — each request with its backend traceId when one was propagated (read it with getTrace). Use after searchRumSessions or when a support case names a session.",
  risk: 'read',
  input: sessionInput,
  parameters: objectSchema(
    {
      ...common,
      sessionId: { type: 'string', description: 'the RUM session id' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'events to return (default 200)' },
    },
    ['app', 'sessionId'],
  ),
  async run(ctx, input) {
    const { app, scope } = await scopeOf(ctx, input)
    const detail = await rumSession(scope, input.sessionId, Math.min(input.limit ?? 200, 500))
    if (!detail) return { found: false, note: 'no events for this session in the window — widen "from" (up to 30 days)' }
    return {
      found: true,
      application: { id: app.id, name: app.name },
      id: detail.id,
      truncated: detail.truncated,
      partial: detail.partial,
      context: detail.context,
      events: detail.events.map(({ props: _props, ...e }) => ({
        ...e,
        ...(e.error ? { error: { ...e.error, stack: shortStack(e.error.stack) } } : {}),
      })),
    }
  },
  cite: (input, output) => {
    const o = output as { application?: { id: string; name: string } }
    return o.application ? cite(o.application, `sessions/${input.sessionId}`, `session ${input.sessionId.slice(0, 8)}`) : []
  },
}

// ---- getRumVitals --------------------------------------------------------------------------

const vitalsInput = z.object({ ...commonInput })

const getRumVitals: AssistantTool<z.infer<typeof vitalsInput>> = {
  name: 'getRumVitals',
  description:
    "Real-user health of one application over a window: sessions, page views, the share of sessions that saw an error, Web Vitals p75 (LCP, INP, CLS, FCP, TTFB) with good/needs-improvement/poor counts, and each app version users ran with when it first appeared — to tell whether a release made it worse.",
  risk: 'read',
  input: vitalsInput,
  parameters: objectSchema(common, ['app']),
  async run(ctx, input) {
    const { app, scope } = await scopeOf(ctx, input)
    const o = await rumOverview(scope)
    return {
      application: { id: app.id, name: app.name },
      window: { from: new Date(scope.fromMs).toISOString(), to: new Date(scope.toMs).toISOString() },
      partial: o.partial,
      totals: o.totals,
      // a share 0–1; null with no sessions — never read that as 0%
      errorRate: o.errorRate,
      vitals: o.vitals,
      versions: o.versions,
      environments: o.environments,
      ...(o.totals.sessions === 0 ? { note: 'no real-user data in this window — is rum.js installed (Real users → Install)?' } : {}),
    }
  },
  cite: (_input, output) => {
    const o = output as { application?: { id: string; name: string } }
    return o.application ? cite(o.application, 'overview') : []
  },
}

export const ASSISTANT_RUM_TOOLS: AssistantTool<never>[] = [searchRumSessions, getRumSession, getRumVitals] as unknown as AssistantTool<never>[]
