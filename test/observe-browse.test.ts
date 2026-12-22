import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { catalogFromExposition, selectorWithLabel, suggestExpr } from '../src/modules/observe/browse.js'
import { metaFor, parseExposition, parseExpositionMeta } from '../src/modules/observe/prometheus.js'
import { scrapeSchema } from '../src/modules/observe/schemas.js'

/**
 * The metric browser over a REAL page: a Keycloak/Infinispan `/metrics` dump, which
 * is the shape that made the browser worth building — hundreds of series, names
 * nobody remembers, a `cache` label with a dozen values, and the `-1` sentinel that
 * an unguarded `sum()` would chart as a number.
 */

const page = readFileSync(fileURLToPath(new URL('./fixtures/keycloak-metrics.txt', import.meta.url)), 'utf8')

describe('exposition metadata', () => {
  it('reads HELP and TYPE, and tolerates an empty HELP', () => {
    const meta = parseExpositionMeta(page)
    expect(meta.get('vendor_statistics_average_read_time')).toEqual({
      help: 'Average number of milliseconds for a read operation on the cache',
      type: 'gauge',
    })
    // Keycloak emits `# HELP vendor_jgroups_... ` with nothing after it
    expect(meta.get('vendor_jgroups_unicast3_get_num_unacked_messages')).toEqual({ help: null, type: 'gauge' })
    expect(meta.get('vendor_statistics_store_primary_owner_total')?.type).toBe('counter')
  })

  it('resolves a histogram part to the base name it was declared on', () => {
    const meta = new Map(Object.entries({ http_server_requests: { help: 'h', type: 'histogram' as const } }))
    expect(metaFor(meta, 'http_server_requests_bucket')?.type).toBe('histogram')
    expect(metaFor(meta, 'nothing_like_it')).toBeNull()
  })
})

describe('catalog', () => {
  const catalog = catalogFromExposition(page)
  const byName = new Map(catalog.metrics.map((m) => [m.name, m]))

  it('groups every series on the page under its name', () => {
    expect(catalog.series).toBe(parseExposition(page).length)
    expect(catalog.metrics.length).toBeGreaterThan(50)
    expect(catalog.metrics.length).toBeLessThan(catalog.series)
    expect(catalog.labelsKnown).toBe(true)
    expect(catalog.truncated).toBe(false)
  })

  it('collects a label picker from the label sets', () => {
    const m = byName.get('vendor_statistics_average_read_time')!
    expect(m.seriesCount).toBeGreaterThan(5)
    expect(m.labels.cache).toContain('sessions')
    expect(m.labels.cache).toContain('users')
    // sorted, so the picker is stable between browses
    expect(m.labels.cache).toEqual([...m.labels.cache].sort())
  })

  it('suggests rate() for a counter and an aggregate for a multi-series gauge', () => {
    expect(byName.get('vendor_statistics_store_primary_owner_total')!.suggested).toBe(
      'rate(vendor_statistics_store_primary_owner_total)',
    )
    // an additive name adds up; an average read time across caches does not
    expect(byName.get('vendor_statistics_average_read_time')!.suggested).toBe(
      'avg(vendor_statistics_average_read_time)',
    )
  })

  it('leaves a single-series gauge bare', () => {
    expect(byName.get('vendor_memoryPool_Metaspace_usage_bytes')!.suggested).toBe('vendor_memoryPool_Metaspace_usage_bytes')
  })

  it('guesses the unit from the name suffix', () => {
    expect(byName.get('vendor_memoryPool_Metaspace_usage_bytes')!.unit).toBe('bytes')
    expect(byName.get('vendor_statistics_average_read_time_nanos')!.unit).toBe('ms')
    expect(byName.get('vendor_cache_container_health_free_memory_kb')!.unit).toBe('bytes')
  })

  it('flags a metric whose every series is the "statistic off" sentinel', () => {
    // Infinispan writes -1 for a cross-site replication time it never measured;
    // summing twelve of those is a panel that is wrong rather than empty
    const off = byName.get('vendor_rpc_manager_minimum_xsite_replication_time')!
    expect(off.allSentinel).toBe(true)
    expect(off.suggested).toBe('vendor_rpc_manager_minimum_xsite_replication_time')
  })
})

describe('suggestExpr', () => {
  const s = (name: string, type: Parameters<typeof suggestExpr>[1], n: number, hasSumCount = false) =>
    suggestExpr(name, type, Array.from({ length: n }, () => ({ name, labels: {}, value: 1 })), hasSumCount).expr

  it('prefers mean() when both halves of a timer are on the page', () => {
    expect(s('http_request_duration', 'summary', 2, true)).toBe('mean(http_request_duration)')
  })

  it('reads a _total name as a counter even when the page declares no type', () => {
    expect(s('requests_total', 'untyped', 3)).toBe('rate(requests_total)')
  })

  it('sums an additive gauge and averages the rest', () => {
    expect(s('jvm_memory_used_bytes', 'gauge', 8)).toBe('sum(jvm_memory_used_bytes)')
    expect(s('cache_hit_ratio', 'gauge', 8)).toBe('avg(cache_hit_ratio)')
  })
})

describe('selectorWithLabel', () => {
  it('adds a matcher to a bare name', () => {
    expect(selectorWithLabel('cache_entries', 'cache', 'users')).toBe('cache_entries{cache="users"}')
  })

  it('adds one inside a function call', () => {
    expect(selectorWithLabel('sum(cache_entries)', 'cache', 'users')).toBe('sum(cache_entries{cache="users"})')
  })

  it('appends to an existing matcher list', () => {
    expect(selectorWithLabel('sum(cache_entries{node="a"})', 'cache', 'users')).toBe(
      'sum(cache_entries{node="a",cache="users"})',
    )
  })

  it('escapes a quote in the value rather than breaking the selector', () => {
    expect(selectorWithLabel('x', 'l', 'a"b')).toBe('x{l="a\\"b"}')
  })
})

describe('browse route body', () => {
  // the browse/evaluate routes fill a placeholder mapping before validation — there is
  // nothing mapped yet, and the scrape schema requires at least one entry. If that
  // placeholder ever stops validating, both routes 400 on every call.
  it('accepts the placeholder mapping for every browsable driver', () => {
    for (const scrape of [
      { type: 'prometheus', url: 'http://keycloak:9990/metrics' },
      { type: 'promql', url: 'http://prometheus:9090' },
    ]) {
      const parsed = scrapeSchema.safeParse({ ...scrape, mapping: { placeholder: 'placeholder' } })
      expect(parsed.success, `${scrape.type}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
    }
  })
})
