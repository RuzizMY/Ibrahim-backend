import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { canRead } from '../teams/gate.js'
import { CALENDAR_KINDS, loadCalendar, type CalendarKind } from './service.js'

/**
 * `GET /calendar?from&to[&kinds=deployment,case,case_due,alert,workflow_run]` —
 * deployments, support cases (opened + SLA due), alerts and workflow runs on one
 * time axis.
 *
 * It rides each module's OWN read scope rather than minting `read:calendar`:
 * the calendar shows nothing a token could not already list, and a new scope
 * would lock every issued token out of it. A kind whose scope is missing is
 * left out and reported `allowed: false`, never refused as a whole — a token
 * that may read deployments should still see a deploy calendar.
 */

const KIND_SCOPE: Record<CalendarKind, string> = {
  deployment: 'read:deployments',
  case: 'read:support',
  case_due: 'read:support',
  alert: 'read:alerts',
  workflow_run: 'read:workflows',
}

/** Six weeks covers a month grid with its leading and trailing days; wider is a report, not a calendar. */
const MAX_WINDOW_MS = 43 * 24 * 60 * 60 * 1000

const querySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  kinds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((k) => k.trim()).filter(Boolean) : [...CALENDAR_KINDS]))
    .pipe(z.array(z.enum(CALENDAR_KINDS))),
})

export async function calendarRoutes(app: FastifyInstance): Promise<void> {
  app.get('/calendar', { preHandler: [app.requireRole('viewer')] }, async (req) => {
    const query = querySchema.parse(req.query)
    const from = new Date(query.from)
    const to = new Date(query.to)
    if (to <= from) throw errors.badRequest('invalid_window', '`to` must be after `from`')
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw errors.badRequest('window_too_wide', 'A calendar window is at most 43 days')
    }
    return loadCalendar(
      { workspaceId: req.workspaceId!, from: from.toISOString(), to: to.toISOString() },
      query.kinds,
      // docs/TEAMS.md §6.2 — a kind the caller's modules exclude is left out and reported, like a missing scope
      (kind) => canRead(req, KIND_SCOPE[kind]),
    )
  })
}
