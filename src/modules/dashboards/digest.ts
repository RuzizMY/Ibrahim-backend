import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import type { Role } from '../../plugins/auth.js'
import { getMemberRole } from '../../plugins/auth.js'
import { canSend, sendNotification } from '../data-sources/senders.js'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import type { Config as DriverConfig } from '../data-sources/drivers.js'
import { loadViz } from '../visualizations/service.js'
import { compilePages, loadDashboard, panelData } from './service.js'
import type { PanelDef } from './schemas.js'

/**
 * PLAN_12 D6 §20 — the scheduled report, as a digest.
 *
 * §2.1 removed server-side export outright, which made "attachment: PDF /
 * Excel / CSV" undeliverable. Rather than quietly dropping the acceptance
 * criterion, this delivers the thing the attachment existed to carry: the
 * numbers, run server-side on the cron, rendered inline, with a link back to
 * the dashboard for everything a paragraph cannot hold.
 *
 * Two rules make it safe to schedule:
 *
 * **It runs as the AUTHOR** — the person who scheduled it, with the role and
 * the dataset policies they hold *today*, re-read at send time rather than
 * frozen when the workflow was written. PLAN_10's `investigate` set the
 * precedent: automation must never read past the human behind it. A digest can
 * therefore never mail a recipient rows its author could not open.
 *
 * **It refuses rather than sends an empty message.** A digest with no numbers
 * in it is worse than no digest: it trains everyone to ignore the next one.
 */

export const digestSpecSchema = z.object({
  dashboardId: z.string().uuid(),
  panelIds: z.array(z.string().max(64)).max(20).default([]),
  subject: z.string().max(500).default(''),
  intro: z.string().max(20_000).default(''),
  dashboardUrl: z.string().url().max(2048).optional(),
})

export type DigestSpec = z.infer<typeof digestSpecSchema>

/** Panel forms that collapse to one number — what a digest can actually say out loud. */
const SUMMARY_TYPES = new Set(['kpi', 'gauge'])

export interface DigestValue {
  panelId: string
  title: string
  /** the metric's own label, when the panel asked for one by name */
  label: string | null
  value: number | string | null
  error: string | null
}

export interface DigestResult {
  dashboardId: string
  dashboardName: string
  subject: string
  text: string
  values: DigestValue[]
  link: string
}

/**
 * Which panels a digest reads.
 *
 * Named ids win. Otherwise the summary panels, because those are the ones
 * already designed to be one number — turning a 200-row table into a sentence
 * would mean inventing which row mattered.
 */
async function digestPanels(workspaceId: string, panels: PanelDef[], wanted: string[]): Promise<PanelDef[]> {
  if (wanted.length > 0) {
    const byId = new Map(panels.map((p) => [p.id, p]))
    const missing = wanted.filter((id) => !byId.has(id))
    if (missing.length > 0) throw errors.notFound('panel', missing.join(', '))
    return wanted.map((id) => byId.get(id)!)
  }
  const summaries: PanelDef[] = []
  for (const panel of panels) {
    const type = panel.vizId
      ? (await loadViz(workspaceId, panel.vizId).catch(() => null))?.type
      : ((panel.inline as { type?: string } | null)?.type ?? null)
    if (type && SUMMARY_TYPES.has(type)) summaries.push(panel)
  }
  return summaries
}

/** The headline number a summary panel produced: its first metric, first row. */
function headline(result: {
  fields: Array<{ key: string; label: string; kind: string }>
  rows: Array<Record<string, unknown>>
}): { label: string | null; value: number | string | null } {
  const metric = result.fields.find((f) => f.kind === 'metric') ?? result.fields[0]
  if (!metric) return { label: null, value: null }
  const raw = result.rows[0]?.[metric.key]
  if (raw === null || raw === undefined) return { label: metric.label, value: null }
  if (typeof raw === 'number') return { label: metric.label, value: raw }
  const asNumber = Number(raw)
  return { label: metric.label, value: Number.isFinite(asNumber) ? asNumber : String(raw) }
}

const formatValue = (value: number | string | null): string => {
  if (value === null) return 'no data'
  if (typeof value === 'string') return value
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/**
 * Build the digest. Reads only — nothing here writes, so a failed send leaves
 * no half-finished state to reconcile.
 */
export async function buildDigest(
  redis: Redis,
  workspaceId: string,
  spec: DigestSpec,
  authorId: string,
): Promise<DigestResult> {
  // The author's role is re-read now, not taken from whatever it was when the
  // workflow was saved: someone demoted last month must not still be reading at
  // their old level through a schedule they left behind.
  const role = await getMemberRole(workspaceId, authorId)
  if (!role) {
    throw errors.forbidden('the workflow author is no longer a member of this workspace, so the digest cannot be run as them')
  }
  const security = { userId: authorId, role: role as Role }

  const dashboard = await loadDashboard(workspaceId, spec.dashboardId)
  const panels = await digestPanels(workspaceId, compilePages(dashboard).flatMap((p) => p.panels), spec.panelIds)
  if (panels.length === 0) {
    throw errors.badRequest(
      'no_digest_panels',
      'This dashboard has no summary panels to report — add a KPI or gauge panel, or name the panels explicitly',
    )
  }

  const values: DigestValue[] = []
  for (const panel of panels) {
    try {
      const result = await panelData(redis, workspaceId, dashboard, panel.id, {}, { security, userId: authorId })
      const { label, value } = headline(result as never)
      values.push({ panelId: panel.id, title: panel.title, label, value, error: null })
    } catch (err) {
      // One panel that cannot be read must not cost the whole digest. It is
      // reported by name, because a number silently missing from a report is
      // the failure mode that matters here.
      values.push({
        panelId: panel.id,
        title: panel.title,
        label: null,
        value: null,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (values.every((v) => v.error !== null)) {
    throw new Error(`every panel in this digest failed to read: ${values[0]!.error}`)
  }

  const base = (spec.dashboardUrl ?? config.PORTAL_URL).replace(/\/$/, '')
  const link = `${base}/dashboards?id=${dashboard.id}`
  const lines = values.map((v) =>
    v.error ? `• ${v.title}: unavailable (${v.error})` : `• ${v.title}: ${formatValue(v.value)}`,
  )
  const subject = spec.subject || dashboard.name
  const text = [spec.intro, ...lines, '', link].filter((part) => part !== '').join('\n')

  return { dashboardId: dashboard.id, dashboardName: dashboard.name, subject, text, values, link }
}

export interface DigestChannel {
  sourceId: string
  to?: string[]
}

/**
 * Send a built digest through the shipped notification connectors — the same
 * six senders alerts fan out to. No second channel list, no second template
 * engine, and a connector that cannot send is a refusal at the connector, not a
 * silent no-op.
 */
export async function deliverDigest(
  workspaceId: string,
  digest: DigestResult,
  channels: DigestChannel[],
): Promise<Array<{ sourceId: string; delivered: boolean; detail: string }>> {
  const out: Array<{ sourceId: string; delivered: boolean; detail: string }> = []
  for (const channel of channels) {
    const source = await loadSource(workspaceId, channel.sourceId)
    if (!canSend(source.type)) {
      throw errors.badRequest('wrong_source_type', `${source.type} connector cannot send a digest`)
    }
    const secrets = await loadSourceSecrets(source.id)
    try {
      const detail = await sendNotification(source.type, source.config as DriverConfig, secrets, {
        subject: digest.subject,
        text: digest.text,
        ...(channel.to && channel.to.length > 0 ? { to: channel.to } : {}),
      })
      out.push({ sourceId: source.id, delivered: true, detail })
    } catch (err) {
      // One dead connector must not stop the others; the failure rides back on
      // the task result so the run shows it rather than reporting success.
      out.push({ sourceId: source.id, delivered: false, detail: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}
