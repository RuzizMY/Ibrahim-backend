import { describe, expect, it } from 'vitest'
import { azureCpuSeries, gcpCpuSeries, isAzureVmId, isGcpInstanceId } from '../src/modules/cloud-accounts/cpu.js'
import type { JsonGet } from '../src/modules/cloud-accounts/relations.js'

/**
 * Observed CPU outside AWS (docs/CLOUD.md Phase 6): Azure Monitor and Cloud
 * Monitoring answer in one unit (percent), an empty hour is absent rather than
 * 0, and an id can never steer the call to another path or widen a filter.
 */

const window = { startTime: new Date('2026-11-01T00:00:00Z'), endTime: new Date('2026-11-08T00:00:00Z'), period: 3600 }
const SUB = '00000000-0000-0000-0000-000000000001'
const VM = `/subscriptions/${SUB}/resourcegroups/prod-rg/providers/microsoft.compute/virtualmachines/web-1`

function fake(pages: unknown[]): { get: JsonGet; urls: string[] } {
  const urls: string[] = []
  const get = (async (url: string) => {
    urls.push(url)
    return pages.shift()
  }) as JsonGet
  return { get, urls }
}

describe('azureCpuSeries', () => {
  it('reads Percentage CPU on the VM and skips hours with no sample', async () => {
    const { get, urls } = fake([
      {
        value: [
          {
            name: { value: 'Percentage CPU' },
            timeseries: [
              {
                data: [
                  { timeStamp: '2026-11-01T01:00:00Z', average: 41.5 },
                  { timeStamp: '2026-11-01T00:00:00Z', average: 12 },
                  { timeStamp: '2026-11-01T02:00:00Z' },
                ],
              },
            ],
          },
        ],
      },
    ])
    const points = await azureCpuSeries(get, 'https://management.azure.com/', SUB, VM, window)
    expect(points).toEqual([
      { t: '2026-11-01T00:00:00Z', value: 12 },
      { t: '2026-11-01T01:00:00Z', value: 41.5 },
    ])
    const url = new URL(urls[0]!)
    expect(url.pathname).toBe(`${VM}/providers/Microsoft.Insights/metrics`)
    expect(url.searchParams.get('metricnames')).toBe('Percentage CPU')
    expect(url.searchParams.get('interval')).toBe('PT1H')
    expect(url.searchParams.get('aggregation')).toBe('Average')
  })

  it('accepts only a VM id inside the account subscription', () => {
    expect(isAzureVmId(SUB, VM)).toBe(true)
    expect(isAzureVmId(SUB.toUpperCase(), VM)).toBe(true)
    expect(isAzureVmId('other-sub', VM)).toBe(false)
    expect(isAzureVmId(SUB, `${VM}/../../storageaccounts/x`)).toBe(false)
    expect(isAzureVmId(SUB, `/subscriptions/${SUB}/resourcegroups/rg/providers/microsoft.storage/storageaccounts/x`)).toBe(false)
  })
})

describe('gcpCpuSeries', () => {
  it('scales the utilization fraction to percent and follows pages', async () => {
    const { get, urls } = fake([
      {
        timeSeries: [{ points: [{ interval: { endTime: '2026-11-01T02:00:00Z' }, value: { doubleValue: 0.255 } }] }],
        nextPageToken: 'p2',
      },
      { timeSeries: [{ points: [{ interval: { endTime: '2026-11-01T01:00:00Z' }, value: { doubleValue: 0.1 } }] }] },
    ])
    const points = await gcpCpuSeries(get, 'https://monitoring.googleapis.com', 'my-proj', '123456789', window)
    expect(points.map((p) => p.t)).toEqual(['2026-11-01T01:00:00Z', '2026-11-01T02:00:00Z'])
    expect(points[0]!.value).toBeCloseTo(10)
    expect(points[1]!.value).toBeCloseTo(25.5)
    expect(urls).toHaveLength(2)
    const first = new URL(urls[0]!)
    expect(first.pathname).toBe('/v3/projects/my-proj/timeSeries')
    expect(first.searchParams.get('filter')).toBe(
      'metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.labels.instance_id="123456789"',
    )
    expect(first.searchParams.get('aggregation.alignmentPeriod')).toBe('3600s')
    expect(new URL(urls[1]!).searchParams.get('pageToken')).toBe('p2')
  })

  it('refuses an id that could widen the filter', async () => {
    expect(isGcpInstanceId('123')).toBe(true)
    expect(isGcpInstanceId('1" OR metric.type="x')).toBe(false)
    await expect(gcpCpuSeries(fake([]).get, 'https://m', 'p', 'web-1', window)).rejects.toThrow()
  })
})
