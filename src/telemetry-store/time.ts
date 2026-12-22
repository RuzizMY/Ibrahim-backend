import { AppError } from '../lib/errors.js'

/**
 * docs/CLICKHOUSE.md §5.6 — time anchors are resolved HERE, in Node, so no store has to parse
 * Elasticsearch date math. ClickHouse has no `now-15m`, and two stores reading the same anchor
 * two different ways would be two different windows.
 *
 * Accepted: `now`, `now±<n><unit>` (`ms s m h d w M y`), an optional rounding suffix (`now/d`,
 * `now-1d/d`), an ISO instant or date, or epoch milliseconds. Semantics follow ES date math:
 *
 *   - `M` and `y` are CALENDAR months and years, not 30 / 365 days, clamped to the month's end;
 *   - rounding is UTC and goes DOWN for a lower bound and UP (to the unit's last millisecond)
 *     for an upper bound — `from: now/d, to: now/d` is today, whole.
 *
 * Anything that is not date math is passed through unchanged: a store parses an ISO string
 * the same way ES did, and re-formatting it here could only lose precision.
 */

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }

const MATH = /^now((?:[+-]\d+(?:ms|s|m|h|d|w|M|y))*)(?:\/(s|m|h|d|w|M|y))?$/
const STEP = /([+-])(\d+)(ms|s|m|h|d|w|M|y)/g

/** month/year arithmetic clamped to the target month's last day, as java.time (ES) does: Mar 31 − 1M = Feb 28 */
function addCalendar(ms: number, sign: number, n: number, unit: 'M' | 'y'): number {
  const d = new Date(ms)
  const months = d.getUTCFullYear() * 12 + d.getUTCMonth() + sign * n * (unit === 'M' ? 1 : 12)
  const year = Math.floor(months / 12)
  const month = months - year * 12
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const day = Math.min(d.getUTCDate(), lastDay)
  return Date.UTC(year, month, day) + (ms - Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}

function roundDown(ms: number, unit: string): number {
  const d = new Date(ms)
  switch (unit) {
    case 'y':
      return Date.UTC(d.getUTCFullYear(), 0, 1)
    case 'M':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
    case 'w': {
      // ES weeks start on Monday
      const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
      const dow = (d.getUTCDay() + 6) % 7
      return day - dow * 86_400_000
    }
    default:
      return ms - (ms % UNIT_MS[unit]!)
  }
}

function roundUp(ms: number, unit: string): number {
  const start = roundDown(ms, unit)
  const next =
    unit === 'y' || unit === 'M' ? addCalendar(start, 1, 1, unit) : start + (unit === 'w' ? UNIT_MS.w! : UNIT_MS[unit]!)
  return next - 1
}

/** Date math → epoch ms; null when `anchor` is not date math. */
export function resolveDateMath(anchor: string, now: number, opts: { upper?: boolean } = {}): number | null {
  const m = MATH.exec(anchor.trim())
  if (!m) return null
  let ms = now
  for (const step of m[1]!.matchAll(STEP)) {
    const sign = step[1] === '-' ? -1 : 1
    const n = Number(step[2])
    const unit = step[3]!
    ms = unit === 'M' || unit === 'y' ? addCalendar(ms, sign, n, unit) : ms + sign * n * UNIT_MS[unit]!
  }
  if (m[2]) ms = opts.upper ? roundUp(ms, m[2]) : roundDown(ms, m[2])
  return ms
}

/**
 * A scope bound as the store receives it: date math → an ISO instant, everything else as given.
 * `upper` marks the `to` bound, which rounds up.
 */
export function resolveTime(anchor: string | undefined, now: number, opts: { upper?: boolean } = {}): string | undefined {
  if (anchor === undefined) return undefined
  const ms = resolveDateMath(anchor, now, opts)
  if (ms !== null) return new Date(ms).toISOString()
  if (!anchor.trim()) {
    throw new AppError('invalid_time_range', 'an empty time is not a time — use now-15m style or an ISO instant', 400)
  }
  return anchor
}

/** Both bounds of a scope, resolved against one `now` so `from` and `to` cannot straddle a tick. */
export function resolveRange<T extends { from?: string; to?: string }>(scope: T, now = Date.now()): T {
  if (scope.from === undefined && scope.to === undefined) return scope
  return { ...scope, from: resolveTime(scope.from, now), to: resolveTime(scope.to, now, { upper: true }) }
}
