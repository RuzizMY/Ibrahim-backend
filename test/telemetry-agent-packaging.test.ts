import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraNodes } from '../src/db/schema/infra.js'
import {
  bindAgentPlatform,
  EMBEDDED_PIPELINE_MIN_VERSION,
  enrollmentOtlpDefault,
} from '../src/modules/telemetry/collectors.js'
import { renderOtelCol } from '../src/modules/telemetry/render/otelcol.js'
import { renderPipeline } from '../src/modules/telemetry/render/pipeline.js'
import type { CollectorConfig, TelemetryPlatform } from '../src/modules/telemetry/schemas.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * DATADOG_IMPLT_2 A3 — one binary everywhere, and what that changes on the plane.
 *
 * Two things moved when the collectors stopped being a separate install:
 *
 *   - a NEW Linux / Windows / Docker enrollment on an agent with the pipeline compiled in
 *     (>= 2.6.0) gets OTLP receive on by default; Kubernetes, older agents and every
 *     existing row do not
 *   - a Docker agent's receiver binds the container's interfaces, because its loopback is a
 *     namespace nothing else can reach; the host publishes it on ITS loopback
 *
 * The pure block always runs. The enrollment block needs Postgres + Redis.
 */

const cfgFor = (platform: TelemetryPlatform): CollectorConfig => ({
  platform,
  sources: [],
  otlp: { enabled: true, grpcPort: 4317, httpPort: 4318 },
  resource: {},
})
const target = (platform: TelemetryPlatform) => ({
  ingestUrl: 'https://plane.example/api/v1',
  stateDir: '/var/lib/ibrahim/collectors',
  configVersion: 1,
  platform,
})

describe('OTLP default at enrollment', () => {
  it('is on for a capable agent on linux, windows and docker', () => {
    for (const platform of ['linux', 'windows', 'docker'] as const) {
      expect(enrollmentOtlpDefault({ platform, agentVersion: '2.6.0-go' }).enabled, platform).toBe(true)
      expect(enrollmentOtlpDefault({ platform, agentVersion: '3.0.0' }).enabled, platform).toBe(true)
    }
    expect(EMBEDDED_PIPELINE_MIN_VERSION).toBe('2.6.0')
  })

  it('stays off for kubernetes, older agents and an unparseable version', () => {
    expect(enrollmentOtlpDefault({ platform: 'kubernetes', agentVersion: '2.6.0-go' }).enabled).toBe(false)
    for (const agentVersion of ['2.5.0-go', '2.3.0', 'unknown', null, undefined]) {
      expect(enrollmentOtlpDefault({ platform: 'linux', agentVersion }).enabled, String(agentVersion)).toBe(false)
    }
  })

  it('keeps the shipped ports', () => {
    expect(enrollmentOtlpDefault({ platform: 'linux', agentVersion: '2.6.0-go' })).toEqual({
      enabled: true,
      grpcPort: 4317,
      httpPort: 4318,
    })
  })
})

describe('OTLP receiver bind', () => {
  const endpoints = (yaml: string | null) => (yaml ?? '').match(/endpoint: [\d.]+:43\d\d/g)

  it('binds loopback on a bare host, all interfaces in a container or a pod', () => {
    expect(endpoints(renderPipeline(cfgFor('linux'), target('linux')))).toEqual([
      'endpoint: 127.0.0.1:4317',
      'endpoint: 127.0.0.1:4318',
    ])
    expect(endpoints(renderPipeline(cfgFor('windows'), target('windows')))).toEqual([
      'endpoint: 127.0.0.1:4317',
      'endpoint: 127.0.0.1:4318',
    ])
    for (const platform of ['docker', 'kubernetes'] as const) {
      expect(endpoints(renderPipeline(cfgFor(platform), target(platform))), platform).toEqual([
        'endpoint: 0.0.0.0:4317',
        'endpoint: 0.0.0.0:4318',
      ])
    }
  })

  it('renders the same bind in the legacy otelcol.yaml, so both shapes agree', () => {
    for (const platform of ['linux', 'docker', 'kubernetes'] as const) {
      expect(endpoints(renderOtelCol(cfgFor(platform), target(platform))), platform).toEqual(
        endpoints(renderPipeline(cfgFor(platform), target(platform))),
      )
    }
  })
})

// ---- enrollment ------------------------------------------------------------------------------

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function enroll(name: string, platform: TelemetryPlatform, agentVersion: string): Promise<string> {
  const created = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name } }))
  expect(created.statusCode, created.body).toBe(201)
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    // no `resource`: a linux host with nothing else to remember must still get a row
    // purely because OTLP now defaults on
    payload: { joinToken: created.json().joinToken, agentVersion, platform },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  return reg.json().nodeId as string
}

const collectorsOf = async (nodeId: string) => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/telemetry/collectors/${nodeId}` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as { version: number; otlp: { enabled: boolean }; sources: Array<{ kind: string }> }
}

describe('enrollment on a one-binary agent', () => {
  beforeAll(async () => {
    app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `t${run}-a3@example.com`, password: 'correct-horse-battery', name: 'a3' },
    })
    expect(res.statusCode).toBe(201)
    const cookie = res.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    owner = { cookie, workspaceId: me.json().workspaces[0].id }
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await closeQueues()
    await closeDb()
  })

  it('a bare linux host on 2.6.0 gets a row with OTLP receive on', async () => {
    const nodeId = await enroll(`a3-linux-${run}`, 'linux', '2.6.0-go')
    const c = await collectorsOf(nodeId)
    expect(c.version).toBe(1)
    expect(c.otlp.enabled).toBe(true)
    expect(c.sources).toEqual([])
  })

  it('a bare linux host on an older agent is left exactly as before — no row', async () => {
    const nodeId = await enroll(`a3-linux-old-${run}`, 'linux', '2.5.0-go')
    const c = await collectorsOf(nodeId)
    expect(c.version).toBe(0)
    expect(c.otlp.enabled).toBe(false)
  })

  it('a docker host on 2.6.0 gets its container source AND OTLP receive', async () => {
    const nodeId = await enroll(`a3-docker-${run}`, 'docker', '2.6.0-go')
    const c = await collectorsOf(nodeId)
    expect(c.otlp.enabled).toBe(true)
    expect(c.sources.map((s) => s.kind)).toEqual(['docker'])
  })

  it('a kubernetes node on 2.6.0 keeps OTLP off — the hostPort is the chart\'s decision', async () => {
    const nodeId = await enroll(`a3-kube-${run}`, 'kubernetes', '2.6.0-go')
    const c = await collectorsOf(nodeId)
    expect(c.otlp.enabled).toBe(false)
    expect(c.sources.map((s) => s.kind)).toEqual(['kubernetes'])
  })

  it('never turns OTLP back on for a row that already exists', async () => {
    const nodeId = await enroll(`a3-rebind-${run}`, 'linux', '2.6.0-go')
    const off = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/telemetry/collectors/${nodeId}`,
        payload: { sources: [], otlp: { enabled: false, grpcPort: 4317, httpPort: 4318 }, resource: {} },
      }),
    )
    expect(off.statusCode, off.body).toBe(200)

    // the path a fleet-token host takes when it re-registers and reclaims its row
    const [node] = await db.select().from(infraNodes).where(eq(infraNodes.id, nodeId)).limit(1)
    await bindAgentPlatform(node!, { platform: 'linux', agentVersion: '2.6.0-go' })
    expect((await collectorsOf(nodeId)).otlp.enabled).toBe(false)
  })
})
