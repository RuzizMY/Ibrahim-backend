import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { rumHealth, rumStoreAvailable, type RumHealth } from '../../telemetry-store/index.js'
import type { RumReadScope } from '../../telemetry-store/index.js'
import { parseDuration, type RumAlertQuery } from '../alerts/schemas.js'
import { NoAnswerError } from '../telemetry/alerts.js'

/**
 * docs/ANALYTICS.md R5 — real-user monitoring as an alert condition. One more own-store kind,
 * the way `deploy` and `ci` were added: no second engine, no table. The notification fan-out,
 * escalation, silencing and incidents already hang off `fireAlert`; this only answers ONE
 * number for one application's window.
 *
 * Rates and percentiles over an empty window throw `NoAnswerError` — the evaluator reads that
 * as "no answer", never as a pass and never as 0%. A partial (timed-out) aggregation throws
 * too: an alert that fires or resolves on half an answer is worse than one that waits.
 */

/** The pure half: the value a check reads off the current window (and the previous one). */
export function rumCheckValue(
  query: Pick<RumAlertQuery, 'check' | 'vital' | 'minSessions'>,
  current: RumHealth,
  previous: RumHealth | null,
): number {
  switch (query.check) {
    case 'errors':
      return current.errors
    case 'error-rate': {
      if (current.sessions < query.minSessions) {
        throw new NoAnswerError(
          current.sessions === 0
            ? 'no real-user sessions in the window — no error rate to measure'
            : `only ${current.sessions} session(s) in the window, ${query.minSessions} needed for an error rate`,
        )
      }
      return Math.min(100, (current.sessionsWithError / current.sessions) * 100)
    }
    case 'vital-p75': {
      const v = current.vitals[query.vital]
      if (!v || v.samples === 0 || v.p75 === null) throw new NoAnswerError(`no ${query.vital} samples in the window`)
      return v.p75
    }
    case 'sessions-drop': {
      const before = previous?.sessions ?? 0
      if (before === 0) throw new NoAnswerError('no sessions in the previous window — nothing to have dropped from')
      return ((before - current.sessions) / before) * 100
    }
  }
}

export async function evaluateRumCheck(workspaceId: string, query: RumAlertQuery): Promise<number> {
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.id, query.appId), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  // a deleted app is an eval error ("no answer"), not a quiet zero
  if (!app) throw new Error('this application no longer exists')
  if (!rumStoreAvailable()) throw new Error('real-user monitoring needs the platform Elasticsearch')

  const now = Date.now()
  const span = parseDuration(query.window)
  const scope: RumReadScope = {
    workspaceId,
    appId: app.id,
    fromMs: now - span,
    toMs: now,
    ...(query.env ? { env: query.env } : {}),
    ...(query.version ? { version: query.version } : {}),
  }
  const vitals = query.check === 'vital-p75' ? [query.vital] : []
  const current = await rumHealth(scope, vitals)
  if (current.partial) throw new Error('the real-user read timed out or was partial — no answer this round')
  let previous: RumHealth | null = null
  if (query.check === 'sessions-drop') {
    const before = await rumHealth({ ...scope, fromMs: now - 2 * span, toMs: now - span })
    if (before.partial) throw new Error('the real-user read timed out or was partial — no answer this round')
    previous = before
  }
  return rumCheckValue(query, current, previous)
}
