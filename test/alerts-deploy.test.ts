import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { closeDb, db } from '../src/db/index.js'
import { deployments } from '../src/db/schema/deployments.js'
import { applications } from '../src/db/schema/applications.js'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { evaluateDeployCheck } from '../src/modules/deployments/alerts.js'

/**
 * A `deploy` alert condition: failed, rolled-back and stuck application deployments,
 * counted from the deploy runner's own rows. Postgres only.
 */

const ws = randomUUID()
const serviceA = randomUUID()
const serviceB = randomUUID()
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

describe('deploy condition schema', () => {
  it('parses with defaults and carries no source', () => {
    const parsed = conditionSchema.parse({
      query: { kind: 'deploy', check: 'failed' },
      operator: '>',
      threshold: 0,
      evaluateEvery: '1m',
    })
    expect(parsed.query).toMatchObject({ kind: 'deploy', window: '1h', stuckMinutes: 30 })
  })
  it('refuses an unknown check and an unknown environment', () => {
    const base = { operator: '>', threshold: 0, evaluateEvery: '1m' }
    expect(conditionSchema.safeParse({ ...base, query: { kind: 'deploy', check: 'exploded' } }).success).toBe(false)
    expect(conditionSchema.safeParse({ ...base, query: { kind: 'deploy', check: 'failed', environment: 'qa' } }).success).toBe(false)
  })
})

describe('evaluateDeployCheck', () => {
  const appId = randomUUID()

  afterAll(async () => {
    await db.delete(deployments).where(eq(deployments.workspaceId, ws))
    await db.delete(applications).where(eq(applications.workspaceId, ws))
    await closeDb()
  })

  it('counts by status, window, application and environment', async () => {
    const row = (serviceId: string, environment: 'staging' | 'production', status: string, startedMin: number, finishedMin: number | null) => ({
      workspaceId: ws,
      serviceId,
      environment,
      version: 'v1',
      status: status as 'failed',
      strategy: 'rolling' as const,
      triggeredBy: { kind: 'manual' },
      startedAt: ago(startedMin),
      finishedAt: finishedMin == null ? null : ago(finishedMin),
      createdAt: ago(startedMin),
    })
    await db.insert(deployments).values([
      row(serviceA, 'production', 'failed', 10, 5),
      row(serviceA, 'staging', 'unhealthy', 20, 15),
      row(serviceA, 'production', 'failed', 300, 290), // outside the hour
      row(serviceA, 'production', 'healthy', 10, 5),
      row(serviceB, 'production', 'failed', 10, 5),
      row(serviceA, 'production', 'rolled_back', 30, 25),
      row(serviceA, 'production', 'in_progress', 90, null), // stuck
      row(serviceA, 'production', 'in_progress', 2, null), // still young
    ])
    await db.insert(applications).values({ id: appId, workspaceId: ws, name: 'shop', slug: `shop-${appId.slice(0, 8)}`, serviceId: serviceA } as typeof applications.$inferInsert)

    const q = { kind: 'deploy' as const, window: '1h', stuckMinutes: 30 }
    expect(await evaluateDeployCheck(ws, { ...q, check: 'failed' })).toBe(3)
    expect(await evaluateDeployCheck(ws, { ...q, check: 'failed', appId })).toBe(2)
    expect(await evaluateDeployCheck(ws, { ...q, check: 'failed', appId, environment: 'production' })).toBe(1)
    expect(await evaluateDeployCheck(ws, { ...q, check: 'failed', window: '24h' })).toBe(4)
    expect(await evaluateDeployCheck(ws, { ...q, check: 'rolled-back' })).toBe(1)
    expect(await evaluateDeployCheck(ws, { ...q, check: 'stuck' })).toBe(1)
    // another workspace sees none of it
    expect(await evaluateDeployCheck(randomUUID(), { ...q, check: 'failed' })).toBe(0)
  })

  it('throws for an application that no longer exists', async () => {
    await expect(evaluateDeployCheck(ws, { kind: 'deploy', check: 'failed', appId: randomUUID(), window: '1h', stuckMinutes: 30 })).rejects.toThrow(
      /no longer exists/,
    )
  })
})
