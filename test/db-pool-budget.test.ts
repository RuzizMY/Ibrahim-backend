import { describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { poolBudgetReport } from '../src/db/index.js'

describe('db pool budget', () => {
  const base = {
    ...config,
    DB_POOL_MAX: 4,
    DB_POOL_MAX_API: undefined,
    DB_POOL_MAX_WORKER: 6,
    DB_POOL_MAX_INGEST: undefined,
    DB_POOL_MAX_RUNTIME: 2,
    DB_POOL_RESERVE: 3,
  }

  it('sums every listed process with its role cap', () => {
    const r = poolBudgetReport({ ...base, DB_POOL_ROLES: 'api,api,worker,runtime', DB_POOL_BUDGET: 0 })
    expect(r.processes.map((p) => p.max)).toEqual([4, 4, 6, 2])
    expect(r.planned).toBe(16)
    expect(r.fits).toBeNull()
  })

  it('flags a plan the pooler cannot hold, counting the reserve', () => {
    expect(poolBudgetReport({ ...base, DB_POOL_ROLES: 'api,worker', DB_POOL_BUDGET: 13 }).fits).toBe(true)
    expect(poolBudgetReport({ ...base, DB_POOL_ROLES: 'api,worker', DB_POOL_BUDGET: 12 }).fits).toBe(false)
  })

  it('refuses an unknown role', () => {
    expect(() => poolBudgetReport({ ...base, DB_POOL_ROLES: 'api,cron', DB_POOL_BUDGET: 15 })).toThrow(/cron/)
  })
})
