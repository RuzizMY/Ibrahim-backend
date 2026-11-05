import type { MetricPoint } from './aws-deep.js'
import type { JsonGet } from './relations.js'

/**
 * docs/CLOUD.md Phase 6 — observed CPU for a VM outside AWS, so Compare & plan
 * can offer a SMALLER size for Azure and GCP the way it does for EC2/RDS.
 *
 *   Azure  Azure Monitor `Percentage CPU` on the VM's ARM id (platform metric,
 *          no agent needed), hourly average
 *   GCP    Cloud Monitoring `compute.googleapis.com/instance/cpu/utilization`
 *          for the instance id, hourly mean. GCP reports a FRACTION (0..1);
 *          it is scaled to a percentage so every provider answers in one unit.
 *
 * Memory is not read: neither publishes guest memory without an in-guest agent,
 * and the alternatives engine never guesses it.
 *
 * The caller names a resource, never a URL — both ids are validated before they
 * touch a path or a filter, so a crafted id cannot point the call elsewhere or
 * widen a Monitoring filter.
 */

export interface CpuWindow {
  startTime: Date
  endTime: Date
  /** seconds; hourly is what "peak of hourly averages" means */
  period: number
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const arr = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.map(rec) : [])

const sorted = (points: MetricPoint[]) => points.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))

/** ISO-8601 duration Azure Monitor accepts for `interval` (PT1M … P1D). */
function azureInterval(seconds: number): string {
  if (seconds >= 86400) return 'P1D'
  if (seconds >= 3600) return `PT${Math.floor(seconds / 3600)}H`
  return `PT${Math.max(1, Math.floor(seconds / 60))}M`
}

const AZURE_VM_ID = /^\/subscriptions\/([^/]+)\/resourcegroups\/[\w\-.()]+\/providers\/microsoft\.compute\/virtualmachines\/[\w\-.]+$/i

/** An ARM virtual-machine id inside THIS subscription — nothing else reaches a URL. */
export const isAzureVmId = (subscriptionId: string, id: string): boolean => {
  const m = AZURE_VM_ID.exec(id)
  return !!m && m[1]!.toLowerCase() === subscriptionId.toLowerCase()
}

/** Compute Engine instance ids are numeric; anything else could widen the Monitoring filter. */
export const isGcpInstanceId = (id: string): boolean => /^\d{1,24}$/.test(id)

export async function azureCpuSeries(
  get: JsonGet,
  base: string,
  subscriptionId: string,
  vmId: string,
  w: CpuWindow,
): Promise<MetricPoint[]> {
  if (!isAzureVmId(subscriptionId, vmId)) throw new Error('not a virtual machine in this subscription')
  const qs = new URLSearchParams({
    'api-version': '2018-01-01',
    metricnames: 'Percentage CPU',
    timespan: `${w.startTime.toISOString()}/${w.endTime.toISOString()}`,
    interval: azureInterval(w.period),
    aggregation: 'Average',
  })
  const body = rec(await get<unknown>(`${base.replace(/\/$/, '')}${vmId}/providers/Microsoft.Insights/metrics?${qs}`))
  const points: MetricPoint[] = []
  for (const metric of arr(body.value)) {
    for (const series of arr(metric.timeseries)) {
      for (const d of arr(series.data)) {
        // an hour with no sample has no `average` — absent, never 0
        if (typeof d.average === 'number') points.push({ t: String(d.timeStamp ?? ''), value: d.average })
      }
    }
  }
  return sorted(points)
}

export async function gcpCpuSeries(
  get: JsonGet,
  base: string,
  projectId: string,
  instanceId: string,
  w: CpuWindow,
): Promise<MetricPoint[]> {
  if (!isGcpInstanceId(instanceId)) throw new Error('not a Compute Engine instance id')
  const qs = new URLSearchParams({
    filter: `metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.labels.instance_id="${instanceId}"`,
    'interval.startTime': w.startTime.toISOString(),
    'interval.endTime': w.endTime.toISOString(),
    'aggregation.alignmentPeriod': `${w.period}s`,
    'aggregation.perSeriesAligner': 'ALIGN_MEAN',
  })
  const points: MetricPoint[] = []
  let pageToken = ''
  // a week of hourly points is one page; the cap only bounds a misbehaving API
  for (let page = 0; page < 10; page += 1) {
    if (pageToken) qs.set('pageToken', pageToken)
    const body = rec(
      await get<unknown>(`${base.replace(/\/$/, '')}/v3/projects/${encodeURIComponent(projectId)}/timeSeries?${qs}`),
    )
    for (const series of arr(body.timeSeries)) {
      for (const p of arr(series.points)) {
        const v = rec(p.value).doubleValue
        if (typeof v === 'number') points.push({ t: String(rec(p.interval).endTime ?? ''), value: v * 100 })
      }
    }
    pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (!pageToken) break
  }
  return sorted(points)
}
