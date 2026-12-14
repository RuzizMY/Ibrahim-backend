import { describe, expect, test, vi } from 'vitest'
import { config } from '../src/config.js'
import { buildctlArgs, buildkitBuilder } from '../src/modules/pipelines/imagebuild/buildkit.js'
import { classicBuilder } from '../src/modules/pipelines/imagebuild/classic.js'
import { buildKitOnly, parseBuildFeatures, railpackConflict } from '../src/modules/pipelines/imagebuild/features.js'
import { describeInfo, parseRailpack, prepareArgs, scopePlanCaches } from '../src/modules/pipelines/imagebuild/railpack.js'

/** the shape `railpack prepare` v0.46.1 wrote for a small npm app (trimmed) */
const PLAN = JSON.stringify({
  $schema: 'https://schema.railpack.com',
  caches: {
    apt: { directory: '/var/cache/apt', type: 'locked' },
    'npm-install': { directory: '/root/.npm', type: 'shared' },
  },
  steps: [
    { name: 'packages:apt', commands: [{ cmd: 'apt-get install -y libatomic1', caches: ['apt'] }] },
    { name: 'install', commands: [{ cmd: 'npm install', caches: ['npm-install'] }], secrets: ['NPM_TOKEN'] },
  ],
  deploy: { startCommand: 'node index.js' },
})

describe('reading `with.railpack` (docs/BUILDKIT.md B6)', () => {
  test('absent or false is a Dockerfile build', () => {
    expect(parseRailpack({})).toEqual({ ok: true, railpack: null })
    expect(parseRailpack({ railpack: false })).toEqual({ ok: true, railpack: null })
  })
  test('true detects everything; an object overrides commands and the config file', () => {
    expect(parseRailpack({ railpack: true })).toEqual({ ok: true, railpack: { buildCmd: null, startCmd: null, configFile: null } })
    expect(parseRailpack({ railpack: { buildCmd: 'npm run build', start: 'node dist/main.js', configFile: './deploy/railpack.json' } })).toEqual({
      ok: true,
      railpack: { buildCmd: 'npm run build', startCmd: 'node dist/main.js', configFile: 'deploy/railpack.json' },
    })
  })
  test('refuses what it cannot pass on safely', () => {
    expect(parseRailpack({ railpack: 'yes' })).toMatchObject({ ok: false })
    expect(parseRailpack({ railpack: { startCmd: 42 } })).toMatchObject({ ok: false })
    expect(parseRailpack({ railpack: { startCmd: 'x'.repeat(2001) } })).toMatchObject({ ok: false })
    for (const configFile of ['../railpack.json', '/etc/passwd', 'a/../../b', '--verbose', '']) {
      expect(parseRailpack({ railpack: { configFile } })).toMatchObject({ ok: false })
    }
  })
  test('ssh and platforms are refused with Railpack; a secret id must be a variable name', () => {
    const f = (w: Record<string, unknown>) => {
      const p = parseBuildFeatures(w)
      if (!p.ok) throw new Error(p.error)
      return p.features
    }
    expect(railpackConflict(f({ secrets: ['NPM_TOKEN'] }))).toBeNull()
    expect(railpackConflict(f({ ssh: true }))).toMatch(/ssh/)
    expect(railpackConflict(f({ platforms: ['linux/arm64'] }))).toMatch(/platforms/)
    expect(railpackConflict(f({ secrets: [{ id: 'npm-rc', from: 'NPMRC' }] }))).toMatch(/variable name/)
  })
  test('only BuildKit can build it', async () => {
    expect(buildKitOnly({ secrets: [], ssh: null, platforms: [], railpack: { buildCmd: null, startCmd: null, configFile: null } })).toEqual([
      'Railpack (no Dockerfile)',
    ])
    const lines: string[] = []
    const res = await classicBuilder.build(
      {
        projectId: 'p',
        workspaceId: 'w',
        container: {} as never,
        contextSegments: [],
        dockerfile: 'Dockerfile',
        tag: 'web:1',
        cacheRef: null,
        writesCache: false,
        cacheScope: null,
        registryAuth: undefined,
        secrets: [],
        ssh: null,
        platforms: [],
        railpack: { buildCmd: null, startCmd: null, configFile: null },
      },
      { log: (_s, l) => lines.push(l), isCanceled: async () => false, jobClock: undefined, redis: {} as never, labels: {} },
    )
    expect(res.ok).toBe(false)
    expect(lines.join('\n')).toContain('Railpack (no Dockerfile) need the BuildKit builder')
  })
  test('BuildKit unavailable: fails by name, never falls back to classic', async () => {
    const classic = vi.spyOn(classicBuilder, 'build')
    const prev = config.PIPELINE_BUILDKIT_ADDR
    ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = ''
    const prevPool = config.PIPELINE_BUILDKIT_POOL
    ;(config as { PIPELINE_BUILDKIT_POOL: string }).PIPELINE_BUILDKIT_POOL = ''
    const lines: string[] = []
    try {
      const res = await buildkitBuilder.build(
        {
          projectId: 'p',
          workspaceId: 'w',
          container: {} as never,
          contextSegments: [],
          dockerfile: 'Dockerfile',
          tag: 'web:1',
          cacheRef: null,
          writesCache: false,
          cacheScope: null,
          registryAuth: undefined,
          secrets: [],
          ssh: null,
          platforms: [],
          railpack: { buildCmd: null, startCmd: null, configFile: null },
        },
        { log: (_s, l) => lines.push(l), isCanceled: async () => false, jobClock: undefined, redis: {} as never, labels: {} },
      )
      expect(res.ok).toBe(false)
      expect(classic).not.toHaveBeenCalled()
      expect(lines.join('\n')).toMatch(/needs BuildKit for Railpack/)
    } finally {
      ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = prev
      ;(config as { PIPELINE_BUILDKIT_POOL: string }).PIPELINE_BUILDKIT_POOL = prevPool
      classic.mockRestore()
    }
  })
})

describe('railpack prepare and the build', () => {
  test('prepare gets every value as its own argument, and secret NAMES only', () => {
    const args = prepareArgs({ buildCmd: 'npm run build; rm -rf /', startCmd: 'node a.js', configFile: 'railpack.json' }, ['NPM_TOKEN'])
    expect(args.slice(0, 2)).toEqual(['prepare', '/ibrahim/ctx'])
    expect(args).toContain('--error-missing-start')
    expect(args[args.indexOf('--build-cmd') + 1]).toBe('npm run build; rm -rf /')
    expect(args[args.indexOf('--start-cmd') + 1]).toBe('node a.js')
    expect(args[args.indexOf('--config-file') + 1]).toBe('railpack.json')
    expect(args[args.indexOf('--env') + 1]).toBe('NPM_TOKEN=ibrahim-build-secret')
    expect(prepareArgs({ buildCmd: null, startCmd: null, configFile: null }, [])).not.toContain('--build-cmd')
  })

  test('buildctl runs the plan through the Railpack gateway frontend', () => {
    const args = buildctlArgs({
      dockerfile: 'Dockerfile',
      tag: 'r.io/a/web:1',
      cacheRef: 'r.io/a/web:buildcache',
      writesCache: true,
      rewrittenDockerfile: true,
      secretIds: ['NPM_TOKEN'],
      railpackFrontend: 'ghcr.io/railwayapp/railpack-frontend:v0.46.1',
    })
    expect(args.slice(0, 10)).toEqual([
      '--frontend',
      'gateway.v0',
      '--opt',
      'source=ghcr.io/railwayapp/railpack-frontend:v0.46.1',
      '--local',
      'context=/ibrahim/ctx',
      '--local',
      'dockerfile=/ibrahim/df',
      '--opt',
      'filename=railpack-plan.json',
    ])
    // the registry cache, secrets and the output are the same as a Dockerfile build
    expect(args).toContain('type=registry,ref=r.io/a/web:buildcache-buildkit')
    expect(args).toContain('id=NPM_TOKEN,src=/ibrahim/secrets/NPM_TOKEN')
    expect(args.slice(-2)).toEqual(['--output', 'type=docker,name=r.io/a/web:1'])
  })

  test('every cache mount is renamed to the project; steps follow', () => {
    const { plan, ids } = scopePlanCaches(PLAN, 'proj-1')
    const p = JSON.parse(plan)
    expect(Object.keys(p.caches)).toEqual(['proj-1-apt', 'proj-1-npm-install'])
    expect(p.steps[0].commands[0].caches).toEqual(['proj-1-apt'])
    expect(p.steps[1].commands[0].caches).toEqual(['proj-1-npm-install'])
    expect(p.steps[1].secrets).toEqual(['NPM_TOKEN'])
    expect(ids).toEqual(['proj-1-apt', 'proj-1-npm-install'])
  })

  test('a pull request gets no cache mounts at all', () => {
    const { plan, ids } = scopePlanCaches(PLAN, null)
    const p = JSON.parse(plan)
    expect(p.caches).toBeUndefined()
    expect(JSON.stringify(p.steps)).not.toContain('caches')
    expect(p.deploy.startCommand).toBe('node index.js')
    expect(ids).toEqual([])
  })

  test('not JSON throws, so the build stops rather than sending it on', () => {
    expect(() => scopePlanCaches('nope', 'p')).toThrow()
  })

  test('the info file reads as what was detected, plus warnings', () => {
    expect(
      describeInfo({
        detectedProviders: ['node'],
        resolvedPackages: { node: { name: 'node', resolvedVersion: '22.11.0' } },
        logs: [
          { Level: 'info', Msg: 'Detected Node' },
          { Level: 'warn', Msg: 'package-lock.json detected, assuming npm' },
        ],
      }),
    ).toEqual(['railpack: detected node — node 22.11.0', 'railpack warn: package-lock.json detected, assuming npm'])
    expect(describeInfo({})).toEqual(['railpack: detected no stack'])
  })
})
