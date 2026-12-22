import { beforeEach, describe, expect, it, vi } from 'vitest'

const send = vi.fn()
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (orig) => {
  const real = await orig<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()
  return {
    ...real,
    ElasticLoadBalancingV2Client: class {
      send = send
    },
  }
})
vi.mock('../src/modules/cloud-accounts/service.js', () => ({
  loadAccount: vi.fn(async (_ws: string, id: string) => ({ id, provider: 'aws', config: {} })),
  loadAccountSecrets: vi.fn(async () => ({})),
}))
vi.mock('../src/modules/cloud-accounts/aws-deep.js', () => ({
  resolveAwsCreds: vi.fn(async () => ({ accessKeyId: 'a', secretAccessKey: 'b' })),
}))

const { _clearAlbDnsCache, albEntryAddress, loadBalancerArnOf } = await import(
  '../src/modules/deployments/traffic-router.js'
)

const LB = 'arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/shop-lb/50dc6c495c0c9188'
const LISTENER = 'arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:listener/app/shop-lb/50dc6c495c0c9188/f2f7dc8efc522ab2'
const RULE =
  'arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:listener-rule/app/shop-lb/50dc6c495c0c9188/f2f7dc8efc522ab2/9683b2d02a6cabee'

const router = (aws: Record<string, string>) => ({
  type: 'aws_alb',
  strategy: 'gradual',
  aws: { cloudAccountId: '00000000-0000-4000-8000-000000000001', region: 'ap-southeast-1', ...aws },
})

beforeEach(() => {
  send.mockReset()
  _clearAlbDnsCache()
})

describe('loadBalancerArnOf', () => {
  it('reads the load balancer out of a listener or a rule ARN', () => {
    expect(loadBalancerArnOf(LISTENER)).toBe(LB)
    expect(loadBalancerArnOf(RULE)).toBe(LB)
  })

  it('refuses anything that is not an ELBv2 listener or rule', () => {
    for (const bad of ['', LB, 'arn:aws:ec2:ap-southeast-1:123456789012:instance/i-1', 'listener/app/x/y/z']) {
      expect(loadBalancerArnOf(bad), bad).toBeNull()
    }
  })
})

describe('albEntryAddress', () => {
  it('is null for anything but a configured aws_alb router', async () => {
    expect(await albEntryAddress('ws', null)).toBeNull()
    expect(await albEntryAddress('ws', { type: 'kubernetes_ingress', strategy: 'gradual' })).toBeNull()
    expect(await albEntryAddress('ws', { type: 'aws_alb', strategy: 'gradual', aws: {} })).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it("asks AWS for the ALB's DNS name — from the listener, else the rule — and caches it", async () => {
    send.mockResolvedValue({ LoadBalancers: [{ DNSName: 'Shop-LB-123.ap-southeast-1.ELB.amazonaws.com.' }] })
    const a = await albEntryAddress('ws', router({ ruleArn: RULE }))
    expect(a).toEqual({ address: 'shop-lb-123.ap-southeast-1.elb.amazonaws.com', error: null })
    expect(send.mock.calls[0]![0].input).toEqual({ LoadBalancerArns: [LB] })
    await albEntryAddress('ws', router({ ruleArn: RULE }))
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('says why when there is no ARN to start from, or AWS refuses', async () => {
    expect((await albEntryAddress('ws', router({})))?.error).toMatch(/no listener or rule ARN/)
    send.mockRejectedValue(new Error('AccessDenied: elasticloadbalancing:DescribeLoadBalancers'))
    const r = await albEntryAddress('ws', router({ listenerArn: LISTENER }))
    expect(r?.address).toBe('')
    expect(r?.error).toMatch(/AccessDenied/)
  })
})
