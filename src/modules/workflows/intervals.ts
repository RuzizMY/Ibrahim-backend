import { CronExpressionParser } from 'cron-parser'
import { errors } from '../../lib/errors.js'
import { MAX_BACKFILL_RUNS, type StoredTrigger } from './schemas.js'
import type { WorkflowRow } from './service.js'

/**
 * WORKFLOW_DAG W6 — logical time.
 *
 * A run's identity is the WINDOW OF DATA it is responsible for, not the wall
 * clock it happened to start at. Re-running last night's 02:00 job must process
 * last night's data, and a backfill of last month must be that same job run 30
 * times with 30 different windows — neither is expressible if a task can only
 * ask "what time is it now".
 *
 * The convention is Airflow's, deliberately: a run fired at tick T covers
 * `[previous tick, T)` — the window that just finished accumulating. The tick a
 * run fires ON is therefore its interval END, never its start.
 *
 * §11 open question 1 ("interval semantics for webhook triggers") is answered
 * here: a trigger with no schedule has NO interval. It is not faked into a
 * zero-width window and not silently given "the last hour" — `hasInterval` is
 * false, the columns stay null, and `run.interval` is null in task context, so
 * a graph written against intervals fails loudly on a webhook rather than
 * quietly processing the wrong data.
 */

export interface LogicalInterval {
  start: string
  end: string
}

/** How many intervals `enumerateIntervals` will walk before it gives up on a window. */
const MAX_ENUMERATION_STEPS = 20_000

const iso = (ms: number): string => new Date(ms).toISOString()

/** Triggers that carry a schedule, and therefore a derivable interval. */
export function triggerHasInterval(trigger: StoredTrigger): boolean {
  return trigger.type === 'schedule' || trigger.type === 'interval'
}

/**
 * The interval a run starting at `at` is responsible for.
 *
 * Cron: the latest fire at or before `at` is the interval end; the one before it
 * is the start. Interval triggers: `at` snapped down to the period grid.
 * Everything else: null — see the note above about not inventing a window.
 */
export function intervalFor(trigger: StoredTrigger, at: Date = new Date()): LogicalInterval | null {
  if (trigger.type === 'interval') {
    const everyMs = trigger.everySeconds * 1000
    const end = Math.floor(at.getTime() / everyMs) * everyMs
    return { start: iso(end - everyMs), end: iso(end) }
  }
  if (trigger.type !== 'schedule') return null
  try {
    // `prev()` is exclusive of `currentDate`, so a run that fires exactly on the
    // tick would otherwise be handed the interval BEFORE the one it just closed.
    // A second of slack is what makes "fired at 02:00:00.000" resolve to 02:00.
    const expr = CronExpressionParser.parse(trigger.cron, {
      tz: trigger.timezone,
      currentDate: new Date(at.getTime() + 1000),
    })
    const end = expr.prev().getTime()
    const start = expr.prev().getTime()
    return { start: iso(start), end: iso(end) }
  } catch {
    // an unparseable cron is a save-time error (`validateTrigger`); at run time it
    // must not take the run down, it just means no interval
    return null
  }
}

/** The interval of a workflow's run at `at`, or null when its trigger has none. */
export function workflowInterval(workflow: WorkflowRow, at: Date = new Date()): LogicalInterval | null {
  return intervalFor(workflow.trigger as StoredTrigger, at)
}

/**
 * Every interval whose END falls inside `[from, to]`.
 *
 * The end is what is bounded, not the start: an operator asking to backfill
 * "1–7 March" means the seven runs that PROCESS those days, and the run that
 * processes 7 March fires on 8 March. Bounding on the start would silently drop
 * the last day of every window anyone types.
 */
export function enumerateIntervals(
  trigger: StoredTrigger,
  from: Date,
  to: Date,
  cap = MAX_BACKFILL_RUNS,
): { intervals: LogicalInterval[]; truncated: boolean } {
  const intervals: LogicalInterval[] = []
  const fromMs = from.getTime()
  const toMs = to.getTime()

  if (trigger.type === 'interval') {
    const everyMs = trigger.everySeconds * 1000
    // first grid point at or after `from`
    let end = Math.ceil(fromMs / everyMs) * everyMs
    while (end <= toMs) {
      if (intervals.length >= cap) return { intervals, truncated: true }
      intervals.push({ start: iso(end - everyMs), end: iso(end) })
      end += everyMs
    }
    return { intervals, truncated: false }
  }

  if (trigger.type !== 'schedule') {
    throw errors.badRequest(
      'no_interval',
      'this workflow has no schedule, so it has no intervals to backfill — a backfill needs a schedule or interval trigger',
    )
  }

  let expr
  try {
    expr = CronExpressionParser.parse(trigger.cron, { tz: trigger.timezone, currentDate: from })
  } catch (err) {
    throw errors.badRequest('invalid_cron', `cannot expand a backfill: ${(err as Error).message}`)
  }

  // walk forward from `from`, pairing consecutive fires into [prev, next)
  let prev: number | null = null
  for (let step = 0; step < MAX_ENUMERATION_STEPS; step++) {
    let next: number
    try {
      next = expr.next().getTime()
    } catch {
      break // the expression ran out of dates (bounded expressions can)
    }
    if (next > toMs) break
    if (prev !== null) {
      if (intervals.length >= cap) return { intervals, truncated: true }
      intervals.push({ start: iso(prev), end: iso(next) })
    }
    prev = next
  }

  // A window narrower than one period yields no PAIR of fires, but the interval
  // that ENDS inside it is still real — reach back one tick for its start rather
  // than telling the operator their week contains no monthly run.
  if (intervals.length === 0 && prev !== null) {
    try {
      const back = CronExpressionParser.parse(trigger.cron, {
        tz: trigger.timezone,
        currentDate: new Date(prev),
      })
      const start = back.prev().getTime()
      intervals.push({ start: iso(start), end: iso(prev) })
    } catch {
      // no earlier fire — nothing to backfill
    }
  }

  return { intervals, truncated: false }
}

/**
 * The intervals a schedule missed between `since` and now (catchup).
 *
 * Bounded by `cap` on purpose: re-enabling a workflow paused for six months must
 * not enqueue 4000 runs because nobody thought to look. The caller logs what was
 * dropped — a silent cap here would be the same class of bug as a silent
 * truncation downstream.
 */
export function missedIntervals(
  trigger: StoredTrigger,
  since: Date,
  now: Date = new Date(),
  cap = 100,
): { intervals: LogicalInterval[]; truncated: boolean } {
  if (!triggerHasInterval(trigger)) return { intervals: [], truncated: false }
  const { intervals, truncated } = enumerateIntervals(trigger, since, now, cap + 1)
  // the interval the CURRENT tick is about to run is not "missed"
  const current = intervalFor(trigger, now)
  const missed = intervals.filter((i) => i.end !== current?.end)
  if (missed.length > cap) return { intervals: missed.slice(0, cap), truncated: true }
  return { intervals: missed, truncated }
}

/** Human label for a run's window — "2026-08-16 → 2026-08-17" in the UI. */
export const describeInterval = (interval: LogicalInterval | null): string =>
  interval ? `${interval.start} → ${interval.end}` : 'no interval'
