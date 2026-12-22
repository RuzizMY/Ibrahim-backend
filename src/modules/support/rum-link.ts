import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { rumLocateSession, rumStoreAvailable } from '../../telemetry-store/index.js'
import { recordCaseEvent } from './service.js'

/**
 * docs/ANALYTICS.md R3 — a browser report that names its real-user session (`Rum.getSessionId()`,
 * sent by the support SDK when rum.js runs on the same page) links the case to that session.
 *
 * Which application the session belongs to is read from the session's own events, inside
 * this workspace — the report's `applicationId` is only a claim, and an id typed into a page
 * must never point a case at another application. When the events are not there yet (the
 * SDK flushes every 5 s) the case's application is used, if it exists in this workspace.
 * With neither, the link is still written — the id is evidence — but carries no href.
 *
 * Best-effort: a failure here costs the link, never the report.
 */

export const RUM_SESSION_ID = /^[A-Za-z0-9-]{8,64}$/

const LOOKBACK_MS = 24 * 3_600_000
const LOCATE_TIMEOUT_MS = 3_000

async function locate(workspaceId: string, sessionId: string) {
  if (!rumStoreAvailable()) return null
  const now = Date.now()
  return Promise.race([
    rumLocateSession(workspaceId, sessionId, now - LOOKBACK_MS, now).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), LOCATE_TIMEOUT_MS).unref()),
  ])
}

async function appInWorkspace(workspaceId: string, appId: string | null): Promise<{ id: string; name: string } | null> {
  if (!appId) return null
  const [row] = await db
    .select({ id: applications.id, name: applications.name })
    .from(applications)
    .where(and(eq(applications.id, appId), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  return row ?? null
}

export async function linkRumSession(opts: {
  workspaceId: string
  caseId: string
  caseApplicationId: string | null
  sessionId: string
  actorName: string
}): Promise<void> {
  const { workspaceId, caseId, sessionId } = opts
  if (!RUM_SESSION_ID.test(sessionId)) return
  const found = await locate(workspaceId, sessionId)
  const app = await appInWorkspace(workspaceId, found?.appId ?? opts.caseApplicationId)
  const now = new Date().toISOString()
  const data = {
    title: `Real-user session ${sessionId.slice(0, 12)}`,
    detail: app
      ? `${app.name}${found?.version ? ` · ${found.version}` : ''} — the session the report was filed from`
      : 'The session the report was filed from — no application recorded it yet',
    at: now,
    href: app ? `/apps/${app.id}/rum/sessions/${encodeURIComponent(sessionId)}` : null,
    appId: app?.id ?? null,
    sessionId,
    firstSeen: found?.firstSeen ?? null,
    located: !!found,
  }
  await db
    .insert(supportCaseLinks)
    .values({ workspaceId, caseId, kind: 'related', targetType: 'rum_session', targetId: sessionId, data })
    .onConflictDoUpdate({
      target: [supportCaseLinks.caseId, supportCaseLinks.targetType, supportCaseLinks.targetId],
      set: { data },
    })
  await recordCaseEvent({
    workspaceId,
    caseId,
    type: 'case.linked',
    actorName: opts.actorName,
    message: app ? `Linked to the real-user session in ${app.name}` : 'Linked to a real-user session',
    data: { targetType: 'rum_session', targetId: sessionId },
  })
}
