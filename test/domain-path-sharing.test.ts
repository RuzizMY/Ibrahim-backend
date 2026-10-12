import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { closeDb, db } from '../src/db/index.js'
import { appDomainsExt, appEnvironments, applications } from '../src/db/schema/applications.js'
import { deployTargets, servicesDeploy } from '../src/db/schema/deployments.js'
import { domains } from '../src/db/schema/pipelines.js'
import { addDomain, listDomains, removeDomain } from '../src/modules/applications/domains.js'

/**
 * Sharing a hostname by path, against the real tables. The target is `ssh`, so
 * routing is "wire it yourself" and no cluster is needed: what is under test is
 * who may hold which (hostname, path) pair.
 */

const ws = randomUUID()
const otherWs = randomUUID()
const host = `api-${randomUUID().slice(0, 8)}.example.test`

type App = typeof applications.$inferSelect
type Env = typeof appEnvironments.$inferSelect

async function makeApp(workspaceId: string, slug: string): Promise<{ app: App; environment: Env }> {
  const [target] = await db.insert(deployTargets).values({ workspaceId, name: `t-${slug}`, type: 'ssh' }).returning()
  const [service] = await db
    .insert(servicesDeploy)
    .values({ workspaceId, slug, name: slug, targetId: target!.id })
    .returning()
  const [app] = await db.insert(applications).values({ workspaceId, slug, name: slug, serviceId: service!.id }).returning()
  const [environment] = await db
    .insert(appEnvironments)
    .values({ workspaceId, appId: app!.id, name: 'Production', slot: 'production' })
    .returning()
  return { app: app!, environment: environment! }
}

const add = (a: { app: App; environment: Env }, domain: string, extra: { pathPrefix?: string; stripPrefix?: boolean } = {}) =>
  addDomain({ app: a.app, environment: a.environment, domain, provider: 'manual', actorId: null, ...extra })

let a: Awaited<ReturnType<typeof makeApp>>
let b: Awaited<ReturnType<typeof makeApp>>
let outsider: Awaited<ReturnType<typeof makeApp>>

beforeAll(async () => {
  a = await makeApp(ws, `svc-a-${randomUUID().slice(0, 6)}`)
  b = await makeApp(ws, `svc-b-${randomUUID().slice(0, 6)}`)
  outsider = await makeApp(otherWs, `svc-x-${randomUUID().slice(0, 6)}`)
})

afterAll(async () => {
  const workspaces = [ws, otherWs]
  await db.delete(appDomainsExt).where(inArray(appDomainsExt.workspaceId, workspaces))
  await db.delete(domains).where(inArray(domains.workspaceId, workspaces))
  await db.delete(appEnvironments).where(inArray(appEnvironments.workspaceId, workspaces))
  await db.delete(applications).where(inArray(applications.workspaceId, workspaces))
  await db.delete(servicesDeploy).where(inArray(servicesDeploy.workspaceId, workspaces))
  await db.delete(deployTargets).where(inArray(deployTargets.workspaceId, workspaces))
  await closeDb()
})

describe('applications sharing a hostname by path', () => {
  it('two applications hold the same hostname on different paths', async () => {
    const first = await add(a, host, { pathPrefix: '/service-a' })
    const second = await add(b, `${host}/service-b/`)
    expect(first).toMatchObject({ domain: host, pathPrefix: '/service-a', stripPrefix: true })
    // host/path in the domain box is the same request; stripping is the default
    expect(second).toMatchObject({ domain: host, pathPrefix: '/service-b', stripPrefix: true })
    expect(await db.select().from(domains).where(eq(domains.domain, host))).toHaveLength(2)
  })

  it('stripping can be turned off, and means nothing without a path', async () => {
    const kept = await add(a, host, { pathPrefix: '/raw', stripPrefix: false })
    expect(kept.stripPrefix).toBe(false)
    const whole = await add(a, `whole-${host}`, { stripPrefix: true })
    expect(whole).toMatchObject({ pathPrefix: '', stripPrefix: false })
  })

  it('refuses a path somebody already holds, whichever application asks', async () => {
    await expect(add(b, host, { pathPrefix: 'service-a' })).rejects.toMatchObject({ code: 'domain_taken' })
    await expect(add(a, host, { pathPrefix: '/service-a' })).rejects.toMatchObject({ code: 'domain_taken' })
  })

  it('refuses a bad path before anything is written', async () => {
    await expect(add(a, host, { pathPrefix: '/a*' })).rejects.toMatchObject({ code: 'invalid_path_prefix' })
  })

  it('another workspace gets no path on a hostname it does not hold', async () => {
    await expect(add(outsider, host, { pathPrefix: '/steal' })).rejects.toMatchObject({ code: 'domain_taken' })
    await expect(add(outsider, host)).rejects.toMatchObject({ code: 'domain_taken' })
  })

  it('a whole-hostname domain is still one per hostname', async () => {
    await expect(add(b, `whole-${host}`)).rejects.toMatchObject({ code: 'domain_taken' })
  })

  it('removing one application’s path leaves the other’s alone', async () => {
    const mine = (await listDomains(a.app)).find((d) => d.pathPrefix === '/service-a')!
    await removeDomain(a.app, mine.id)
    const left = await db.select().from(domains).where(eq(domains.domain, host))
    expect(left.map((d) => d.pathPrefix).sort()).toEqual(['/raw', '/service-b'])
    // and the path is free again
    expect(await add(b, host, { pathPrefix: '/service-a' })).toMatchObject({ pathPrefix: '/service-a' })
  })
})
