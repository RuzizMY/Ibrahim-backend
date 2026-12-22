import { afterEach, describe, expect, test, vi } from 'vitest'

// the slot lock, faked: a builder whose host key is in `busy` has no free slot
const busy = new Set<string>()
vi.mock('../src/modules/pipelines/buildlock.js', async (orig) => {
  const real = await orig<typeof import('../src/modules/pipelines/buildlock.js')>()
  return {
    ...real,
    acquireBuildSlot: vi.fn(async (opts: { host: string }) =>
      busy.has(opts.host)
        ? { acquired: false, reason: 'timeout', waitedMs: 0 }
        : { acquired: true, held: { slot: 0, release: async () => {} }, waitedMs: 0 },
    ),
  }
})

const { config } = await import('../src/config.js')
const { buildHostId } = await import('../src/modules/pipelines/buildlock.js')
const pool = await import('../src/modules/pipelines/imagebuild/pool.js')
const { takeBuilder } = await import('../src/modules/pipelines/imagebuild/buildkit.js')
const { CacheCounter, imageBuildStats } = await import('../src/modules/pipelines/imagebuild/stats.js')
const { imageBuildReport } = await import('../src/modules/ci-insights/image-builds.js')

const setConfig = (patch: Record<string, unknown>) => {
  const prev: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = (config as Record<string, unknown>)[k]
    ;(config as Record<string, unknown>)[k] = v
  }
  return () => Object.assign(config, prev)
}

afterEach(() => {
  busy.clear()
  pool.resetBuilderHealth()
  pool.setSrvResolver(null)
})

const b = (name: string, workspaces: string[] | null = null) => ({ name, addr: `tcp://${name}:1234`, concurrency: 4, workspaces })

describe('reading the pool (docs/BUILDKIT.md B5)', () => {
  test('a comma list, one address, discovery, and JSON with names and tenancy', () => {
    expect(pool.parsePool('tcp://bk-a:1234, tcp://bk-b:1234', { concurrency: 4 })).toEqual([
      { kind: 'static', builders: [b('bk-a'), b('bk-b')] },
    ])
    expect(pool.parsePool('', { concurrency: 4 })).toEqual([])
    expect(pool.parsePool('srv+tcp://_buildkit._tcp.buildkitd.ci.svc.cluster.local', { concurrency: 4 })).toEqual([
      { kind: 'srv', record: '_buildkit._tcp.buildkitd.ci.svc.cluster.local' },
    ])
    const json = pool.parsePool('[{"addr":"tcp://10.0.0.5:1234","name":"acme","concurrency":8,"workspaces":["ws-1"]},{"addr":"tcp://shared:1234"}]', { concurrency: 4 })
    expect(json).toEqual([
      {
        kind: 'static',
        builders: [
          { name: 'acme', addr: 'tcp://10.0.0.5:1234', concurrency: 8, workspaces: ['ws-1'] },
          { name: 'shared', addr: 'tcp://shared:1234', concurrency: 4, workspaces: null },
        ],
      },
    ])
  })

  test('a setting that cannot be used says why', () => {
    expect(() => pool.parsePool('http://bk:1234', { concurrency: 4 })).toThrow(/neither tcp/)
    expect(() => pool.parsePool('[{"addr":"tcp://a:1"},{"addr":"tcp://a:2"}]', { concurrency: 4 })).toThrow(/named "a"/)
    expect(() => pool.parsePool('[{"addr":"unix:///run/bk.sock"}]', { concurrency: 4 })).toThrow(/tcp:\/\/host:port/)
    expect(() => pool.parsePool('[oops', { concurrency: 4 })).toThrow(/JSON/)
  })

  test('discovery reads SRV targets as stable pod names, and keeps the last answer through a DNS failure', async () => {
    const restore = setConfig({ PIPELINE_BUILDKIT_POOL: 'srv+tcp://_buildkit._tcp.buildkitd.ci.svc', PIPELINE_BUILDKIT_DISCOVERY_MS: 1000 })
    try {
      let fail = false
      pool.setSrvResolver(async () => {
        if (fail) throw new Error('ESERVFAIL')
        return [
          { name: 'buildkitd-1.buildkitd.ci.svc.', port: 1234 },
          { name: 'buildkitd-0.buildkitd.ci.svc', port: 1234 },
        ]
      })
      const first = await pool.resolvePool()
      expect(first.builders.map((x) => [x.name, x.addr])).toEqual([
        ['buildkitd-0', 'tcp://buildkitd-0.buildkitd.ci.svc:1234'],
        ['buildkitd-1', 'tcp://buildkitd-1.buildkitd.ci.svc:1234'],
      ])
      fail = true
      vi.useFakeTimers({ now: Date.now() + 5_000 })
      const again = await pool.resolvePool()
      vi.useRealTimers()
      expect(again.builders).toHaveLength(2)
      expect(again.problems).toEqual([])
    } finally {
      restore()
    }
  })

  test('discovery that never answered leaves no builders and names the problem', async () => {
    const restore = setConfig({ PIPELINE_BUILDKIT_POOL: 'srv+tcp://_buildkit._tcp.nowhere' })
    try {
      pool.setSrvResolver(async () => {
        throw new Error('ENOTFOUND')
      })
      const res = await pool.resolvePool()
      expect(res.builders).toEqual([])
      expect(res.problems[0]).toMatch(/discovery of _buildkit._tcp.nowhere failed/)
    } finally {
      restore()
    }
  })
})

describe('which builder a build goes to', () => {
  test('tenancy: a dedicated workspace uses only its own builders, and nobody else uses them', () => {
    const all = [b('shared-1'), b('shared-2'), b('acme-1', ['ws-acme'])]
    expect(pool.eligibleBuilders(all, 'ws-acme').map((x) => x.name)).toEqual(['acme-1'])
    expect(pool.eligibleBuilders(all, 'ws-other').map((x) => x.name)).toEqual(['shared-1', 'shared-2'])
    expect(pool.eligibleBuilders([b('acme-1', ['ws-acme'])], 'ws-other')).toEqual([])
  })

  test('affinity: a project keeps its builder, and adding one moves only the projects it wins', () => {
    const three = [b('bk-0'), b('bk-1'), b('bk-2')]
    const projects = Array.from({ length: 300 }, (_, i) => `project-${i}`)
    const before = new Map(projects.map((p) => [p, pool.rankBuilders(three, p)[0]!.name]))
    // stable across calls and across list order
    for (const p of projects.slice(0, 20)) expect(pool.rankBuilders([...three].reverse(), p)[0]!.name).toBe(before.get(p))
    // spread: every builder gets a fair share
    for (const name of ['bk-0', 'bk-1', 'bk-2']) expect([...before.values()].filter((v) => v === name).length).toBeGreaterThan(60)
    const four = [...three, b('bk-3')]
    let moved = 0
    for (const p of projects) {
      const now = pool.rankBuilders(four, p)[0]!.name
      if (now !== before.get(p)) {
        moved++
        expect(now).toBe('bk-3') // a project only ever moves TO the new builder
      }
    }
    expect(moved).toBeGreaterThan(30)
    expect(moved).toBeLessThan(130)
  })

  test('a builder that did not answer goes last until its time is up', () => {
    const restore = setConfig({ PIPELINE_BUILDKIT_DOWN_MS: 60_000 })
    try {
      const two = [b('bk-0'), b('bk-1')]
      const usual = pool.rankBuilders(two, 'p')[0]!.name
      pool.markDown(usual)
      expect(pool.rankBuilders(two, 'p', pool.isDown).map((x) => x.name)).toEqual([...two.map((x) => x.name).filter((n) => n !== usual), usual])
      vi.useFakeTimers({ now: Date.now() + 61_000 })
      expect(pool.isDown(usual)).toBe(false)
      vi.useRealTimers()
    } finally {
      restore()
    }
  })

  const io = { redis: {} as never, isCanceled: async () => false, log: () => {} }

  test('takes the usual builder when it has a slot', async () => {
    const order = [b('bk-0'), b('bk-1')]
    const taken = await takeBuilder(order, io)
    expect(taken.ok && taken.builder.name).toBe('bk-0')
  })

  test('spills to another builder once the usual one has been busy long enough', async () => {
    const restore = setConfig({ PIPELINE_BUILDKIT_SPILL_AFTER_MS: 0 })
    try {
      busy.add(buildHostId('buildkit+tcp://bk-0:1234'))
      const taken = await takeBuilder([b('bk-0'), b('bk-1')], io)
      expect(taken.ok && taken.builder.name).toBe('bk-1')
    } finally {
      restore()
    }
  })

  test('before the spill time, waits for the usual builder rather than taking a cold one', async () => {
    const restore = setConfig({ PIPELINE_BUILDKIT_SPILL_AFTER_MS: 60_000, PIPELINE_DOCKER_SLOT_WAIT_MS: 1_000 })
    try {
      busy.add(buildHostId('buildkit+tcp://bk-0:1234'))
      const lines: string[] = []
      const taken = await takeBuilder([b('bk-0'), b('bk-1')], { ...io, log: (_s, l) => lines.push(l) })
      expect(taken).toMatchObject({ ok: false, reason: 'timeout' })
      expect(lines[0]).toMatch(/bk-0 is running as many builds as allowed/)
    } finally {
      restore()
    }
  })
})

describe('build numbers (docs/BUILDKIT.md §6 rule 5)', () => {
  test('BuildKit: RUN/COPY/ADD vertices and which of them were CACHED; FROM and internal steps do not count', () => {
    const c = new CacheCounter()
    for (const line of [
      '#1 [internal] load build definition from Dockerfile',
      '#3 [stage-0 1/4] FROM docker.io/library/node:20-slim@sha256:abc',
      '#3 CACHED',
      '#5 [stage-0 2/4] COPY . .',
      '#5 CACHED',
      '#6 [linux/amd64 stage-0 3/4] RUN npm ci',
      '#6 0.5 added 100 packages',
      '#6 DONE 4.2s',
      '#7 [linux/arm64 stage-0 3/4] RUN npm ci',
      '#7 CACHED',
    ])
      c.push(line)
    expect(c.result()).toEqual({ steps: 3, cached: 2 })
  })

  test('classic: "Using cache" under RUN/COPY/ADD steps only', () => {
    const c = new CacheCounter()
    for (const line of ['Step 1/5 : FROM node:20-slim', '---> Using cache', 'Step 2/5 : COPY . .', '---> Using cache', 'Step 3/5 : RUN npm ci', '---> Running in 1234', 'Step 4/5 : ENV A=1', '---> Using cache', 'Step 5/5 : CMD npm start'])
      c.push(line)
    expect(c.result()).toEqual({ steps: 2, cached: 1 })
  })

  test('the step record: build time is the step less the queue', () => {
    expect(imageBuildStats({ builder: 'buildkit', name: 'bk-0', queueMs: 1200, spilled: true }, 9_000, { steps: 4, cached: 3 })).toEqual({
      builder: 'buildkit',
      name: 'bk-0',
      queueMs: 1200,
      buildMs: 7800,
      steps: 4,
      cached: 3,
      spilled: true,
      fallback: null,
    })
  })

  test('CI insights: per builder and per pool member; failed builds count but do not set the times; old steps are skipped', () => {
    const step = (status: string, imageBuild: unknown) => ({ name: 'Build image', status, imageBuild })
    const run = (steps: unknown[]) => ({ id: 'r', projectId: 'p', number: 1, trigger: 'push', status: 'success', commit: null, createdAt: '', startedAt: null, finishedAt: null, durationMs: null, jobs: [{ id: 'build', name: 'build', status: 'success', steps }] })
    const bk = (name: string, buildMs: number, queueMs: number, cached: number, extra = {}) => ({ builder: 'buildkit', name, queueMs, buildMs, steps: 4, cached, spilled: false, fallback: null, ...extra })
    const report = imageBuildReport([
      run([step('success', bk('bk-0', 10_000, 0, 4)), step('success', bk('bk-0', 20_000, 2_000, 2))]),
      run([step('error', bk('bk-1', 1_000, 0, 0, { spilled: true }))]),
      run([step('success', { builder: 'classic', name: null, queueMs: 60_000, buildMs: 90_000, steps: 4, cached: 1, spilled: false, fallback: 'PIPELINE_BUILDKIT_ADDR is not set' })]),
      run([{ name: 'Build image', status: 'success' }]),
    ] as never)
    expect(report.builds).toBe(4)
    const buildkit = report.byBuilder.find((g) => g.key === 'buildkit')!
    expect(buildkit).toMatchObject({ builds: 3, failed: 1, buildP50Ms: 15_000, spilled: 1 })
    expect(buildkit.cacheHitRatio).toBeCloseTo(6 / 12)
    expect(report.byName.map((g) => [g.key, g.builds])).toEqual([
      ['bk-0', 2],
      ['bk-1', 1],
    ])
    expect(report.fallbacks).toEqual([{ reason: 'PIPELINE_BUILDKIT_ADDR is not set', count: 1 }])
  })
})
