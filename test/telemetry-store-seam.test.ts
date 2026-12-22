import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveDateMath, resolveRange, resolveTime } from '../src/telemetry-store/time.js'

/**
 * docs/CLICKHOUSE.md C1 — the store seam holds by construction, not by review. The platform's own
 * Elasticsearch is reachable only from `src/telemetry-store/`; a customer's cluster only from the
 * connector modules. A reader that builds its own DSL again would fail here, before it can make
 * the ClickHouse cutover a two-store migration.
 */

const SRC = join(import.meta.dirname, '..', 'src')

/** may import the ES client library at all */
const ES_LIBRARY_ALLOWED = [
  'telemetry-store/', // the platform store's ES backend (deleted in C9)
  'modules/query-proxy/', // the customer's cluster
  'modules/data-sources/', // the customer's cluster (connector pools + ping)
  'lib/es-breaker.ts', // the transport the platform client is built with
  'events/retention.ts', // ILM / SLM policy bodies for the platform store's bootstrap (C9)
]

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : []
  })
}

const files = walk(SRC).map((path) => ({ rel: relative(SRC, path), text: readFileSync(path, 'latin1') }))

describe('telemetry store seam (C1)', () => {
  it('imports the platform esClient only inside src/telemetry-store/', () => {
    const offenders = files.filter(
      ({ rel, text }) =>
        !rel.startsWith('telemetry-store/') && /import\s*\{[^}]*\besClient\b[^}]*\}\s*from/.test(text),
    )
    expect(offenders.map((f) => f.rel)).toEqual([])
  })

  it('imports @elastic/elasticsearch only in the store and the customer-cluster connectors', () => {
    const offenders = files.filter(
      ({ rel, text }) =>
        !ES_LIBRARY_ALLOWED.some((allowed) => rel.startsWith(allowed)) && /from '@elastic\/elasticsearch'/.test(text),
    )
    expect(offenders.map((f) => f.rel)).toEqual([])
  })

  it('reaches the ES backend only through the store index', () => {
    const offenders = files.filter(
      ({ rel, text }) => !rel.startsWith('telemetry-store/') && /from '[^']*telemetry-store\/es\//.test(text),
    )
    // query-guard re-exports the ES timeouts it historically owned
    expect(offenders.map((f) => f.rel)).toEqual(['modules/telemetry/query-guard.ts'])
  })
})

describe('date math is resolved in Node (§5.6)', () => {
  const now = Date.parse('2026-03-31T10:20:30.400Z')

  it('subtracts fixed units', () => {
    expect(resolveTime('now-15m', now)).toBe('2026-03-31T10:05:30.400Z')
    expect(resolveTime('now', now)).toBe('2026-03-31T10:20:30.400Z')
    expect(resolveTime('now-1h-30m', now)).toBe('2026-03-31T08:50:30.400Z')
  })

  it('treats M and y as calendar units, as Elasticsearch does', () => {
    expect(resolveTime('now-1M', now)).toBe('2026-02-28T10:20:30.400Z') // clamped, never Feb 31 → Mar 3
    expect(resolveTime('now-1M', Date.parse('2026-03-15T00:00:00Z'))).toBe('2026-02-15T00:00:00.000Z')
    expect(resolveTime('now-1y', Date.parse('2028-02-29T00:00:00Z'))).toBe('2027-02-28T00:00:00.000Z')
    expect(resolveTime('now-1y', Date.parse('2026-06-15T00:00:00Z'))).toBe('2025-06-15T00:00:00.000Z')
  })

  it('rounds a lower bound down and an upper bound up', () => {
    expect(resolveTime('now/d', now)).toBe('2026-03-31T00:00:00.000Z')
    expect(resolveTime('now/d', now, { upper: true })).toBe('2026-03-31T23:59:59.999Z')
    // 2026-03-31 is a Tuesday; ES weeks start on Monday
    expect(resolveTime('now/w', now)).toBe('2026-03-30T00:00:00.000Z')
    expect(resolveTime('now-1d/M', now, { upper: true })).toBe('2026-03-31T23:59:59.999Z')
  })

  it('passes an instant or an epoch through untouched', () => {
    expect(resolveTime('2026-01-01T00:00:00Z', now)).toBe('2026-01-01T00:00:00Z')
    expect(resolveTime('1700000000000', now)).toBe('1700000000000')
    expect(resolveDateMath('2026-01-01', now)).toBeNull()
  })

  it('resolves both bounds of a scope against one now', () => {
    expect(resolveRange({ from: 'now-1h', to: 'now', q: 'x' }, now)).toEqual({
      from: '2026-03-31T09:20:30.400Z',
      to: '2026-03-31T10:20:30.400Z',
      q: 'x',
    })
  })
})
