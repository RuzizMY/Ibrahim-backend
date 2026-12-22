import { describe, expect, it } from 'vitest'
import { correlateVersions, deployMarkers, rumEnvToSlot, versionMatches, type DeployRowLite } from '../src/modules/rum/correlate.js'

/** docs/ANALYTICS.md R3 — the version ↔ deployment join. Pure. */

const dep = (over: Partial<DeployRowLite>): DeployRowLite => ({
  id: 'd1',
  version: '1.0.0',
  commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  environment: 'production',
  status: 'healthy',
  releaseId: null,
  at: '2026-12-07T10:00:00.000Z',
  ...over,
})

describe('versionMatches', () => {
  it('matches equal strings and sha prefixes both ways, never a loose substring', () => {
    const d = dep({})
    expect(versionMatches('1.0.0', d)).toBe(true)
    expect(versionMatches('a1b2c3d', d)).toBe(true)
    expect(versionMatches('A1B2C3D4E5F6', d)).toBe(true)
    expect(versionMatches('a1b2c3', d)).toBe(false) // under git's 7-char floor
    expect(versionMatches('1.0', d)).toBe(false)
    expect(versionMatches('', d)).toBe(false)
    // a release whose version IS the 12-char sha, and a snippet stamped with the full sha
    expect(versionMatches('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', dep({ version: 'a1b2c3d4e5f6', commitSha: '' }))).toBe(true)
  })
})

describe('rumEnvToSlot', () => {
  it('maps common spellings and refuses to guess the rest', () => {
    expect(rumEnvToSlot('prod')).toBe('production')
    expect(rumEnvToSlot(' Staging ')).toBe('staging')
    expect(rumEnvToSlot('development')).toBe('dev')
    expect(rumEnvToSlot('eu-canary')).toBeNull()
    expect(rumEnvToSlot(undefined)).toBeNull()
  })
})

describe('correlateVersions', () => {
  it('picks the latest matching deployment live before the version was first seen', () => {
    const deploys = [
      dep({ id: 'old', at: '2026-12-01T00:00:00.000Z' }),
      dep({ id: 'redeploy', at: '2026-12-07T09:00:00.000Z' }),
      dep({ id: 'later', at: '2026-12-07T12:00:00.000Z' }),
      dep({ id: 'other', version: '2.0.0', commitSha: 'ffffffffffff' }),
    ]
    const [v] = correlateVersions([{ version: '1.0.0', firstSeen: '2026-12-07T09:30:00.000Z', sessions: 4 }], deploys)
    expect(v).toMatchObject({ deploymentId: 'redeploy', lagMs: 30 * 60_000, environment: 'production' })
  })

  it('accepts a version seen while its rollout was still finishing', () => {
    const [v] = correlateVersions(
      [{ version: '1.0.0', firstSeen: '2026-12-07T09:58:00.000Z', sessions: 1 }],
      [dep({ id: 'rolling', at: '2026-12-07T10:00:00.000Z' })],
    )
    expect(v).toMatchObject({ deploymentId: 'rolling', lagMs: -2 * 60_000 })
  })

  it('leaves a version nobody deployed through Ibrahim unmatched', () => {
    const [v] = correlateVersions([{ version: 'hand-built', firstSeen: '2026-12-07T10:00:00.000Z', sessions: 1 }], [dep({})])
    expect(v).toMatchObject({ deploymentId: null, deployedAt: null, lagMs: null })
  })
})

describe('deployMarkers', () => {
  it('keeps only deployments inside the window, oldest first, saying which ones users ran', () => {
    const from = Date.parse('2026-12-07T00:00:00.000Z')
    const to = Date.parse('2026-12-08T00:00:00.000Z')
    const m = deployMarkers(
      [
        dep({ id: 'b', version: '2.0.0', commitSha: '', at: '2026-12-07T15:00:00.000Z' }),
        dep({ id: 'a', at: '2026-12-07T10:00:00.000Z' }),
        dep({ id: 'before', at: '2026-12-06T10:00:00.000Z' }),
      ],
      [{ version: '1.0.0', firstSeen: '2026-12-07T10:05:00.000Z', sessions: 2 }],
      from,
      to,
    )
    expect(m.map((x) => [x.id, x.rumVersion])).toEqual([
      ['a', '1.0.0'],
      ['b', null],
    ])
  })
})
