import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { appEnvironments, applications } from '../src/db/schema/applications.js'
import { servicesDeploy } from '../src/db/schema/deployments.js'
import { monitoredServices } from '../src/db/schema/observe.js'
import { telemetryServices } from '../src/db/schema/telemetry.js'
import { closeQueues } from '../src/queue/index.js'
import { onAppDeploymentHealthy } from '../src/modules/applications/metrics.js'
import { provisionApplication } from '../src/modules/applications/provision.js'
import { closeTimeline } from '../src/modules/applications/timeline.js'
import {
  APP_ENV_LABEL,
  APP_ID_LABEL,
  appIdentityForService,
} from '../src/modules/applications/telemetry.js'
import { enrichApplicationIdentity } from '../src/modules/telemetry/enrich.js'
import type { LogDocument } from '../src/modules/telemetry/schemas.js'

/**
 * PLAN_6 × PLAN_7 end-to-end: create an application, and everything it emits is
 * already wired.
 *
 * The chain this walks is the one a user never sees and would otherwise have to
 * assemble by hand — app → deploy service → workload identity → log attribution →
 * observe service → the app's own Metrics tab. Each link is asserted where it is
 * actually stored, so a break shows up as the link that failed, not as an empty
 * chart three screens away.
 *
 * Postgres + Redis required. Elasticsearch is optional and only gates the search
 * assertion at the end, exactly like the shipped telemetry tests.
 */

const run = Date.now()

let app: FastifyInstance
let esUp = false
let owner: { cookie: string; userId: string; workspaceId: string }
let targetId = ''

let appId = ''
let slug = ''
let serviceId = ''
let environmentId = ''

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-seam@example.com`, password: 'correct-horse-battery', name: 'seam' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  owner = { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `seam-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)
  targetId = target.json().id

  esUp = await fetch(`${config.ES_URL}/_cluster/health`)
    .then((r) => r.ok)
    .catch(() => false)
})

afterAll(async () => {
  await app?.close()
  closeTimeline()
  await closeQueues()
  await closeDb()
})

describe('creating an application wires it to logs and to monitoring', () => {
  it('creates the app the wizard creates', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: { name: `Seam Checkout ${run}`, kind: 'api', config: { port: 3000 }, targetId },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    appId = body.id
    slug = body.slug
    environmentId = body.environments[0].id
    expect(body.environments[0].slot).toBe('production')
  })

  it('provisioning writes a deploy script that carries the identity into the container', async () => {
    const [appRow] = await db.select().from(applications).where(eq(applications.id, appId))
    const [envRow] = await db.select().from(appEnvironments).where(eq(appEnvironments.id, environmentId))
    const result = await provisionApplication(appRow!, envRow!, owner.userId)
    serviceId = result.serviceId

    const [service] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId))
    const script = (service!.deployConfig as { deployScript: string }).deployScript
    expect(script).toContain('-e IBRAHIM_APP_ID="$IBRAHIM_APP_ID"')
    expect(script).toContain('-e OTEL_RESOURCE_ATTRIBUTES="$OTEL_RESOURCE_ATTRIBUTES"')
    expect(script).toContain(`--label ibrahim.app-id="$IBRAHIM_APP_ID"`)
  })

  it('the deploy runner resolves that identity from the service alone', async () => {
    // this is exactly what runner.ts does before handing the context to a driver
    const identity = await appIdentityForService(serviceId, 'production')
    expect(identity).not.toBeNull()
    expect(identity!.app.id).toBe(appId)
    expect(identity!.serviceName).toBe(slug)
    expect(identity!.env.OTEL_RESOURCE_ATTRIBUTES).toContain(`ibrahim.app_id=${appId}`)
    expect(identity!.env.OTEL_SERVICE_NAME).toBe(slug)
    // the k8s carrier: a pod's stdout has no resource attributes, only labels
    expect(identity!.labels[APP_ID_LABEL]).toBe(appId)
    expect(identity!.labels[APP_ENV_LABEL]).toBe('production')
  })

  it('a docker log line that knows only its container name is bound to the app', async () => {
    const doc = {
      '@timestamp': new Date().toISOString(),
      workspaceId: owner.workspaceId,
      nodeId: null,
      severity: 'INFO',
      body: 'listening on 3000',
      source: 'docker',
      attributes: {},
      'container.name': slug,
    } as unknown as LogDocument
    const unrelated = { ...doc, 'container.name': `not-an-app-${run}` } as LogDocument

    await enrichApplicationIdentity(owner.workspaceId, [doc, unrelated])

    expect(doc.appId).toBe(appId)
    // the container name is also what the app reports as its service name, so the
    // line joins the same service as the app's spans
    expect(doc['service.name']).toBe(slug)
    // a container that is not one of our applications is left exactly as it was
    expect(unrelated.appId).toBeUndefined()
  })

  it('telemetry arriving makes it a monitored service, with no user action', async () => {
    // what the T4 discovery flush writes once the app has emitted anything
    const now = new Date().toISOString()
    const [detected] = await db
      .insert(telemetryServices)
      .values({
        workspaceId: owner.workspaceId,
        name: slug,
        environment: 'production',
        signals: { logs: now, traces: now },
      })
      .returning()

    // the deploy runner's healthy hook — the only trigger, no cron needed
    await onAppDeploymentHealthy(serviceId, 'production')

    const [monitored] = await db
      .select()
      .from(monitoredServices)
      .where(
        and(
          eq(monitoredServices.workspaceId, owner.workspaceId),
          eq(monitoredServices.slug, `app-${slug}-production`),
        ),
      )
    expect(monitored, 'the app was not registered with observe').toBeDefined()
    const scrape = monitored!.scrape as { type: string; service: string; environment?: string }
    // no domain exists yet, so it is monitored from OUR OWN telemetry rather than
    // waiting for a URL an internal service may never have
    expect(scrape.type).toBe('telemetry')
    expect(scrape.service).toBe(slug)
    expect(scrape.environment).toBe('production')

    const [linked] = await db.select().from(telemetryServices).where(eq(telemetryServices.id, detected!.id))
    // linked, so `/observe` → Detected does not offer to promote what is promoted
    expect(linked!.monitoredServiceId).toBe(monitored!.id)
  })

  it('the observe screens and the app Metrics tab point at the same service', async () => {
    const services = await app.inject(asOwner({ method: 'GET', url: '/api/v1/services' }))
    expect(services.statusCode, services.body).toBe(200)
    const observed = services.json().items.find((s: { slug: string }) => s.slug === `app-${slug}-production`)
    expect(observed, 'the app is missing from the monitored services list').toBeDefined()

    const metrics = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/metrics?range=1h` }),
    )
    expect(metrics.statusCode, metrics.body).toBe(200)
    expect(metrics.json().monitoredServiceId).toBe(observed.id)

    const detectedList = await app.inject(asOwner({ method: 'GET', url: '/api/v1/telemetry/services' }))
    expect(detectedList.statusCode, detectedList.body).toBe(200)
    const row = detectedList.json().items.find((s: { name: string }) => s.name === slug)
    expect(row?.monitoredServiceId).toBe(observed.id)
  })

  it('the app Logs tab query is a filter the log search accepts', async () => {
    if (!esUp) return // the filter contract is asserted; the data path needs a store
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/telemetry/logs/search',
        payload: { filters: [{ field: 'appId', op: 'eq', value: appId }], from: 'now-1h', limit: 5 },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(Array.isArray(res.json().hits)).toBe(true)
  })
})
