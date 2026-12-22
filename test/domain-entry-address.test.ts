import { beforeEach, describe, expect, it, vi } from 'vitest'

const albEntryAddress = vi.fn()
vi.mock('../src/modules/deployments/traffic-router.js', () => ({ albEntryAddress }))

const { ensureRouting } = await import('../src/modules/applications/domains.js')
import type { AppDeployContext } from '../src/modules/applications/service.js'

const ctx = (targetConfig: Record<string, unknown>, trafficRouter: unknown = null): AppDeployContext =>
  ({
    target: { id: 't', type: 'ssh', config: targetConfig },
    namespace: '',
    deploymentName: 'shop',
    port: 3000,
    trafficRouter,
    workspaceId: 'ws',
  }) as unknown as AppDeployContext

const alb = { type: 'aws_alb' }

beforeEach(() => albEntryAddress.mockReset())

describe('where DNS points for a target with no cluster', () => {
  it('a stated address wins, and AWS is not asked', async () => {
    const r = await ensureRouting(ctx({ entryAddress: '203.0.113.7' }, alb), [])
    expect(r).toEqual({ kind: 'manual', address: '203.0.113.7' })
    expect(albEntryAddress).not.toHaveBeenCalled()
  })

  it("otherwise the aws_alb router's load balancer", async () => {
    albEntryAddress.mockResolvedValue({ address: 'shop-lb.elb.amazonaws.com', error: null })
    const r = await ensureRouting(ctx({}, alb), [])
    expect(r).toEqual({ kind: 'manual', address: 'shop-lb.elb.amazonaws.com' })
  })

  it('an ALB that cannot be read is the error, not the generic hint', async () => {
    albEntryAddress.mockResolvedValue({ address: '', error: 'Could not read the load balancer: AccessDenied' })
    const r = await ensureRouting(ctx({}, alb), [])
    expect(r.address).toBe('')
    expect(r.error).toMatch(/AccessDenied/)
  })

  it('with neither, says where to set one', async () => {
    albEntryAddress.mockResolvedValue(null)
    const r = await ensureRouting(ctx({}), [])
    expect(r.address).toBe('')
    expect(r.error).toMatch(/public address/)
  })
})
