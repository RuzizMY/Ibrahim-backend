/**
 * Pure helpers for the `http` probe driver (plan 15c) — no DB, no network, so
 * they can be unit-tested the same way the prometheus parsers are.
 */

/** Does a status code satisfy an `expectStatus` expression (`200`, `2xx`, `200-299`, or a list)? */
export function statusMatches(status: number, expect: string): boolean {
  return expect.split(',').some((rawPart) => {
    const part = rawPart.trim().toLowerCase()
    const range = /^(\d{3})-(\d{3})$/.exec(part)
    if (range) return status >= Number(range[1]) && status <= Number(range[2])
    if (/^[1-5]xx$/.test(part)) return Math.floor(status / 100) === Number(part[0])
    return status === Number(part)
  })
}

/**
 * Read a dotted path out of a parsed JSON body — `data.orders.total`, array
 * indices allowed (`items.0.value`), optional leading `$.`. Booleans count as
 * 1/0 and numeric strings are coerced, so `"42"` and `true` both chart.
 */
export function readJsonPath(body: unknown, path: string): number | null {
  let cur: unknown = body
  for (const part of path.replace(/^\$\.?/, '').split('.')) {
    if (cur == null || typeof cur !== 'object') return null
    cur = (cur as Record<string, unknown>)[part]
  }
  if (typeof cur === 'number' && Number.isFinite(cur)) return cur
  if (typeof cur === 'boolean') return cur ? 1 : 0
  if (typeof cur === 'string' && cur.trim() !== '' && Number.isFinite(Number(cur))) return Number(cur)
  return null
}

export interface ProbeOutcome {
  /** false when the request never completed (DNS failure, timeout, refused) */
  reachable: boolean
  status: number
  latencyMs: number
  bodyText: string
  contentMatch: string | undefined
  expectStatus: string
}

/**
 * The built-in fields every check records, whatever the target exposes. A down
 * or unreachable site still produces a full set — that is the measurement.
 */
export function probeFields(outcome: ProbeOutcome): Record<string, number> {
  const contentOk = outcome.contentMatch ? outcome.bodyText.includes(outcome.contentMatch) : true
  const up =
    outcome.reachable && statusMatches(outcome.status, outcome.expectStatus) && contentOk ? 1 : 0
  return {
    'probe.checks': 1,
    'probe.up': up,
    'probe.down': up ? 0 : 1,
    'probe.status': outcome.status,
    'probe.latency_ms': outcome.latencyMs,
    'probe.bytes': Buffer.byteLength(outcome.bodyText),
    'probe.content_match': outcome.contentMatch ? (contentOk ? 1 : 0) : 1,
  }
}
