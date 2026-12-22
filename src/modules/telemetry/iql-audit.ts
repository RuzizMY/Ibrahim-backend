import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { writeAudit } from '../../lib/audit.js'
import { auditQuery, type AuditNote, type IqlSignal, type QueryAudit } from '../../telemetry-store/iql/index.js'

/**
 * docs/CLICKHOUSE.md §5.5 step 2 — every stored platform query, read through IQL.
 *
 * Where platform query text is stored today: log and trace ALERT RULES (`condition.query.q`).
 * That is the whole list, checked rather than assumed:
 *
 *   - `saved_searches` rows are bound to a `data_sources` row (`source_id` is NOT NULL): they are
 *     the CUSTOMER's Elasticsearch, which keeps `query_string` through the query proxy and never
 *     meets IQL. The `/logs`, `/traces` and `/events` explorers offer no saved-search menu.
 *   - dashboard panels draw platform data through rollups (`config.platform`), with no query text.
 *   - assistant scopes are (kind, id) pairs; a tool's query is written per turn, never stored.
 *
 * `fix` applies only the same-tree rewrites `auditQuery` offers, one rule at a time, each with an
 * `alert_rule.query_rewritten` audit row. Everything else is printed for a human — IQL is not
 * widened to keep an old query working (§13.4).
 */

export interface StoredQueryFinding extends QueryAudit {
  kind: 'alert_rule'
  id: string
  workspaceId: string
  name: string
  signal: IqlSignal
  q: string
  /** set by `fix`: the rewrite was written */
  rewritten?: boolean
}

export interface IqlAuditReport {
  scanned: number
  failures: StoredQueryFinding[]
  /** accepted, but IQL reads them differently from `query_string` */
  changedMeaning: StoredQueryFinding[]
  byReason: Record<string, number>
  byNote: Partial<Record<AuditNote, number>>
}

export async function auditStoredQueries(opts: { fix?: boolean } = {}): Promise<IqlAuditReport> {
  const rows = await db
    .select({ id: alertRules.id, workspaceId: alertRules.workspaceId, name: alertRules.name, condition: alertRules.condition })
    .from(alertRules)

  const report: IqlAuditReport = { scanned: 0, failures: [], changedMeaning: [], byReason: {}, byNote: {} }
  for (const row of rows) {
    const condition = row.condition as { query?: { kind?: string; q?: string } } | null
    const query = condition?.query
    if (!query || (query.kind !== 'logs' && query.kind !== 'traces')) continue
    const q = query.q?.trim()
    if (!q) continue
    report.scanned++

    const audit = auditQuery(q, query.kind)
    const finding: StoredQueryFinding = {
      kind: 'alert_rule',
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      signal: query.kind,
      q,
      ...audit,
    }
    for (const note of audit.notes) report.byNote[note] = (report.byNote[note] ?? 0) + 1
    if (audit.ok) {
      if (audit.notes.length) report.changedMeaning.push(finding)
      continue
    }
    report.byReason[audit.reason!] = (report.byReason[audit.reason!] ?? 0) + 1
    report.failures.push(finding)

    if (opts.fix && audit.rewrite) {
      const next = { ...(condition as object), query: { ...query, q: audit.rewrite } }
      await db.update(alertRules).set({ condition: next }).where(eq(alertRules.id, row.id))
      await writeAudit({
        workspaceId: row.workspaceId,
        action: 'alert_rule.query_rewritten',
        resourceType: 'alert_rule',
        resourceId: row.id,
        metadata: { before: q, after: audit.rewrite, reason: audit.reason, by: 'iql:audit --fix' },
      })
      finding.rewritten = true
    }
  }
  return report
}
