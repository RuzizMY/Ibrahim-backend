import { describe, expect, it } from 'vitest'
import { fanOutClusters, minorOf, parseLabelSelector, versionRank, type BulkOutcome } from '../src/modules/k8s/fleet.js'
import type { ClusterRow } from '../src/modules/k8s/client.js'

/**
 * PLAN_5 K3 unit coverage — the parts of the fleet layer that decide *what*
 * happens rather than *where the rows come from*: selector parsing, the version
 * comparison the EOL alert check leans on, and the fan-out contract every later
 * bulk phase (addons, blueprints, upgrades) is going to inherit.
 *
 * No database: these are the pure halves, and they are the halves a wrong answer
 * would be silent in.
 */

const cluster = (id: string, name = id): ClusterRow => ({ id, name }) as ClusterRow

describe('label selectors', () => {
  it('splits equality pairs and bare presence keys', () => {
    expect(parseLabelSelector('app=web, tier=frontend ,legacy')).toEqual({
      equals: { app: 'web', tier: 'frontend' },
      present: ['legacy'],
    })
  })

  it('keeps a value containing an = sign intact', () => {
    expect(parseLabelSelector('checksum=a=b').equals).toEqual({ checksum: 'a=b' })
  })

  it('ignores empty terms rather than matching everything', () => {
    expect(parseLabelSelector(' , ,')).toEqual({ equals: {}, present: [] })
  })
})

describe('version comparison', () => {
  it('collapses a patch/build version to its minor', () => {
    expect(minorOf('v1.29.4+k3s1')).toBe('1.29')
    expect(minorOf('1.28')).toBe('1.28')
  })

  it('keeps an unparseable version distinct instead of merging it', () => {
    expect(minorOf('weird-build')).toBe('weird-build')
  })

  it('ranks 1.9 below 1.10 — the comparison a string sort gets wrong', () => {
    expect(versionRank('v1.9.0')!).toBeLessThan(versionRank('1.10.0')!)
  })

  it('has no rank for an unknown version, so callers must decide explicitly', () => {
    expect(versionRank(null)).toBeNull()
    expect(versionRank('nope')).toBeNull()
  })
})

describe('cluster fan-out', () => {
  it('keeps one cluster failing from stopping the rest', async () => {
    const results = await fanOutClusters([cluster('a'), cluster('b'), cluster('c')], async (c) => {
      if (c.id === 'b') throw new Error('unreachable')
      return c.id.toUpperCase()
    })
    expect(results.map((r) => r.ok)).toEqual([true, false, true])
    expect(results[1]!.error).toBe('unreachable')
    expect((results[2] as BulkOutcome<string>).result).toBe('C')
  })

  it('returns outcomes in selection order however they finish', async () => {
    const delays: Record<string, number> = { a: 20, b: 1, c: 10 }
    const results = await fanOutClusters([cluster('a'), cluster('b'), cluster('c')], async (c) => {
      await new Promise((resolve) => setTimeout(resolve, delays[c.id]))
      return c.id
    })
    expect(results.map((r) => r.clusterId)).toEqual(['a', 'b', 'c'])
  })

  it('never runs more than the concurrency limit at once', async () => {
    let inFlight = 0
    let peak = 0
    const clusters = Array.from({ length: 12 }, (_, i) => cluster(`c${i}`))
    await fanOutClusters(
      clusters,
      async () => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
      },
      3,
    )
    expect(peak).toBeLessThanOrEqual(3)
  })
})
