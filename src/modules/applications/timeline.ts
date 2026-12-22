import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { appDeployEvents, applications } from '../../db/schema/applications.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import { classifyFromEvent } from './explain.js'

/**
 * PLAN_6 A2 — the deployment timeline (§13), the event log (§30) and the
 * 8-phase state machine (§33).
 *
 * This file is THE seam. The shipped pipeline and deployment runners call
 * `emitAppEvent` at their existing status transitions; every call is one insert
 * plus one SSE publish, and every call is swallowed on failure. A timeline that
 * cannot be written must never fail a deploy.
 *
 * It deliberately imports nothing from `pipelines/` or `deployments/` — those
 * modules import THIS one, and a cycle between a runner and its telemetry is how
 * you get a worker that will not boot.
 */

export type AppEventPhase =
  | 'pending'
  | 'queued'
  | 'building'
  | 'testing'
  | 'packaging'
  | 'deploying'
  | 'health_check'
  | 'success'
  | 'failed'
  | 'canceled'
  | 'rolled_back'

export type AppEventStatus = 'info' | 'running' | 'success' | 'failed' | 'skipped'

export type AppDeployEventRow = typeof appDeployEvents.$inferSelect

export interface EmitAppEventInput {
  workspaceId: string
  appId: string
  type: string
  phase: AppEventPhase
  status?: AppEventStatus
  message?: string
  deploymentId?: string | null
  runId?: string | null
  environmentId?: string | null
  durationMs?: number | null
  data?: Record<string, unknown>
}

/** Terminal phases — the projection stops advancing once one of these lands. */
const TERMINAL: ReadonlySet<AppEventPhase> = new Set(['success', 'failed', 'canceled', 'rolled_back'])

// worker-side singleton: the runners publish from the worker process, which has
// no Fastify decoration and therefore no hub instance
let timelineRedis: Redis | null = null
function redis(): Redis {
  if (!timelineRedis) timelineRedis = createRedis('app-timeline')
  return timelineRedis
}

export function closeTimeline(): void {
  timelineRedis?.disconnect()
  timelineRedis = null
}

/** SSE channel for one application. Authorized in `applications/routes.ts`. */
export const appChannel = (appId: string): string => `app:${appId}`

export const serializeAppEvent = (row: AppDeployEventRow) => ({
  id: row.id,
  appId: row.appId,
  deploymentId: row.deploymentId,
  runId: row.runId,
  environmentId: row.environmentId,
  type: row.type,
  phase: row.phase as AppEventPhase,
  status: row.status as AppEventStatus,
  message: row.message,
  durationMs: row.durationMs,
  data: row.data,
  at: row.at,
})

/**
 * Append one timeline event and fan it out live. Never throws and never awaits
 * the publish — a runner's control flow must not depend on this file at all.
 */
export async function emitAppEvent(input: EmitAppEventInput): Promise<void> {
  try {
    const [row] = await db
      .insert(appDeployEvents)
      .values({
        workspaceId: input.workspaceId,
        appId: input.appId,
        deploymentId: input.deploymentId ?? null,
        runId: input.runId ?? null,
        environmentId: input.environmentId ?? null,
        type: input.type,
        phase: input.phase,
        status: input.status ?? 'info',
        message: input.message ?? '',
        durationMs: input.durationMs ?? null,
        data: input.data ?? {},
      })
      .returning()
    if (row) {
      void publishRealtimeEvent(redis(), appChannel(row.appId), serializeAppEvent(row), 'event').catch(() => {})
      // A3 §14 — a terminal failure gets an explanation before the user asks for
      // one. Fire-and-forget for the same reason the insert is swallowed: the
      // classifier is telemetry about the deploy, never part of it.
      if (row.phase === 'failed') {
        void classifyFromEvent({
          workspaceId: row.workspaceId,
          appId: row.appId,
          deploymentId: row.deploymentId,
          runId: row.runId,
          environmentId: row.environmentId,
          phase: row.phase,
          message: row.message,
        }).catch(() => {})
      }
    }
  } catch {
    // telemetry is not the deploy
  }
}

// ---- resolution from the runners' point of view ------------------------------------------

/**
 * The runners know a project id or a service id; the timeline needs an app id.
 * Cached per process because a single run emits ~10 events and the mapping only
 * changes when an Application is created or deleted.
 */
const projectCache = new Map<string, { appId: string; workspaceId: string } | null>()
const serviceCache = new Map<string, { appId: string; workspaceId: string } | null>()

export function clearTimelineCaches(): void {
  projectCache.clear()
  serviceCache.clear()
}

async function lookup(
  cache: Map<string, { appId: string; workspaceId: string } | null>,
  key: string,
  column: typeof applications.projectId | typeof applications.serviceId,
): Promise<{ appId: string; workspaceId: string } | null> {
  if (cache.has(key)) return cache.get(key)!
  const [row] = await db
    .select({ appId: applications.id, workspaceId: applications.workspaceId })
    .from(applications)
    .where(eq(column, key))
    .limit(1)
  const hit = row ?? null
  cache.set(key, hit)
  return hit
}

/** Null when this CI project is not wrapped by an Application — the common case today. */
export function appForProject(projectId: string): Promise<{ appId: string; workspaceId: string } | null> {
  return lookup(projectCache, projectId, applications.projectId).catch(() => null)
}

export function appForService(serviceId: string): Promise<{ appId: string; workspaceId: string } | null> {
  return lookup(serviceCache, serviceId, applications.serviceId).catch(() => null)
}

/** Convenience for the runners: resolve, then emit, in one swallowed call. */
export async function emitForProject(
  projectId: string,
  event: Omit<EmitAppEventInput, 'appId' | 'workspaceId'>,
): Promise<void> {
  const hit = await appForProject(projectId)
  if (hit) await emitAppEvent({ ...event, appId: hit.appId, workspaceId: hit.workspaceId })
}

export async function emitForService(
  serviceId: string,
  event: Omit<EmitAppEventInput, 'appId' | 'workspaceId'>,
): Promise<void> {
  const hit = await appForService(serviceId)
  if (hit) await emitAppEvent({ ...event, appId: hit.appId, workspaceId: hit.workspaceId })
}

// ---- reads -------------------------------------------------------------------------------

export interface TimelineQuery {
  deploymentId?: string
  runId?: string
  limit?: number
}

export async function listAppEvents(
  workspaceId: string,
  appId: string,
  query: TimelineQuery = {},
): Promise<AppDeployEventRow[]> {
  const conds = [eq(appDeployEvents.workspaceId, workspaceId), eq(appDeployEvents.appId, appId)]
  if (query.deploymentId) conds.push(eq(appDeployEvents.deploymentId, query.deploymentId))
  if (query.runId) conds.push(eq(appDeployEvents.runId, query.runId))
  const rows = await db
    .select()
    .from(appDeployEvents)
    .where(and(...conds))
    .orderBy(desc(appDeployEvents.at))
    .limit(Math.min(Math.max(query.limit ?? 100, 1), 500))
  return rows.reverse() // oldest first — a timeline reads downward
}

/**
 * §33's 8-phase machine, derived. The last event wins unless a terminal phase has
 * already landed, so a stray late `running` cannot un-fail a failed deploy.
 */
export function phaseOf(events: Pick<AppDeployEventRow, 'phase' | 'status'>[]): AppEventPhase {
  let phase: AppEventPhase = 'pending'
  for (const event of events) {
    if (TERMINAL.has(phase)) break
    phase = event.phase as AppEventPhase
  }
  return phase
}

/** Group a page of events into one entry per attempt, newest attempt first. */
export interface TimelineAttempt {
  deploymentId: string | null
  runId: string | null
  phase: AppEventPhase
  startedAt: string
  finishedAt: string | null
  events: ReturnType<typeof serializeAppEvent>[]
}

export function groupAttempts(rows: AppDeployEventRow[]): TimelineAttempt[] {
  const byKey = new Map<string, AppDeployEventRow[]>()
  for (const row of rows) {
    // a run and the deployment it triggers are one attempt; keying on the run id
    // when present keeps build and deploy events in the same box
    const key = row.runId ?? row.deploymentId ?? row.id
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  const attempts: TimelineAttempt[] = []
  for (const events of byKey.values()) {
    const phase = phaseOf(events)
    attempts.push({
      deploymentId: events.find((e) => e.deploymentId)?.deploymentId ?? null,
      runId: events.find((e) => e.runId)?.runId ?? null,
      phase,
      startedAt: events[0]!.at,
      finishedAt: TERMINAL.has(phase) ? events[events.length - 1]!.at : null,
      events: events.map(serializeAppEvent),
    })
  }
  return attempts.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
}

/** Events for several deployments at once — the deployment list's phase badges. */
export async function eventsForDeployments(
  workspaceId: string,
  deploymentIds: string[],
): Promise<Map<string, AppDeployEventRow[]>> {
  const out = new Map<string, AppDeployEventRow[]>()
  if (deploymentIds.length === 0) return out
  const rows = await db
    .select()
    .from(appDeployEvents)
    .where(
      and(eq(appDeployEvents.workspaceId, workspaceId), inArray(appDeployEvents.deploymentId, deploymentIds)),
    )
    .orderBy(asc(appDeployEvents.at))
  for (const row of rows) {
    if (!row.deploymentId) continue
    out.set(row.deploymentId, [...(out.get(row.deploymentId) ?? []), row])
  }
  return out
}
