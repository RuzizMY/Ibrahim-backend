import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { recordCaseEvent } from '../support/service.js'
import { resolveCase } from '../support/workflow-actions.js'
import { rememberOwnComment } from './incident.js'
import { publishCasePostmortem } from './postmortem.js'
import { TrackerError } from './provider.js'
import { buildNoteDoc } from './record-builder.js'
import { loadTracker } from './registry.js'
import { createRecord, linkRecord, TRACKER_TARGET_TYPE } from './service.js'
import { mergeSnapshot, setLinkData } from './sync.js'

/**
 * TRACKER_SYNC.md §6.4 — the `tracker` workflow action's executor.
 *
 * Every op is a function the case card already calls, with the workflow as the
 * recorded actor. Not the HTTP layer: a workflow is workspace automation authored
 * by somebody who had the right — the same stance as the `support` action.
 *
 * A status set here is a REMOTE status named by the workflow, so it goes straight
 * to the provider; the connector's status map is for mirroring the case's own status.
 */

export interface TrackerOpSpec {
  op: 'create' | 'comment' | 'set_status' | 'link' | 'publish_postmortem'
  /** rendered — a case uuid or a `SUP-n` key */
  caseId: string
  connectorId?: string
  target?: Record<string, unknown>
  status?: string
  /** rendered comment body / record title / reference to link */
  text: string
}

const need = <T>(value: T | undefined | '', what: string, op: string): T => {
  if (value === undefined || value === '') throw errors.badRequest('missing_field', `tracker ${op} action needs ${what}`)
  return value as T
}

export async function runTrackerOp(redis: Redis, workspaceId: string, spec: TrackerOpSpec, workflowName: string): Promise<Record<string, unknown>> {
  const row = await resolveCase(workspaceId, spec.caseId)
  const actor = { id: null, name: `workflow "${workflowName}"` }

  switch (spec.op) {
    case 'create': {
      const connectorId = need(spec.connectorId, 'a tracker connector', 'create')
      const { link, reused } = await createRecord(redis, { workspaceId, caseId: row.id, connectorId, target: spec.target, title: spec.text.trim() || undefined, actor })
      return { caseId: row.id, linkId: link.id, key: link.key, url: link.url, reused }
    }
    case 'link': {
      const connectorId = need(spec.connectorId, 'a tracker connector', 'link')
      const ref = need(spec.text.trim(), 'a template that renders a key, id or link', 'link')
      const { link, existed } = await linkRecord({ workspaceId, caseId: row.id, connectorId, ref, actor })
      return { caseId: row.id, linkId: link.id, key: link.key, url: link.url, existed }
    }
    case 'publish_postmortem': {
      const connectorId = need(spec.connectorId, 'a Notion connector', 'publish_postmortem')
      const result = await publishCasePostmortem(redis, { workspaceId, caseId: row.id, connectorId, actor })
      return { caseId: row.id, url: result.postmortem.url, version: result.postmortem.version, republished: result.republished }
    }
    case 'comment':
    case 'set_status': {
      const text = spec.op === 'comment' ? need(spec.text.trim(), 'a template', 'comment') : ''
      const status = spec.op === 'set_status' ? need(spec.status?.trim(), 'a status', 'set_status') : ''
      const links = (
        await db
          .select()
          .from(supportCaseLinks)
          .where(and(eq(supportCaseLinks.caseId, row.id), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE)))
      ).filter((l) => {
        const d = (l.data ?? {}) as Record<string, any>
        return d.deleted !== true && (!spec.connectorId || d.connectorId === spec.connectorId)
      })
      // nothing linked is an answer, not a failure: the graph may run before a record exists
      if (links.length === 0) return { caseId: row.id, records: 0 }

      const doc = spec.op === 'comment' ? await buildNoteDoc(row, { authorName: actor.name, body: text }) : null
      const results: Array<{ key: string | null; ok: boolean; reason?: string }> = []
      for (const link of links) {
        const d = (link.data ?? {}) as Record<string, any>
        const tr = await loadTracker(workspaceId, d.connectorId)
        try {
          if (doc) {
            const { commentId } = await tr.provider.addComment(tr.conn, d.remoteId, doc)
            // ours, with no note behind it — must not come back as a pulled comment
            await rememberOwnComment(redis, tr.row.id, commentId)
            results.push({ key: d.key ?? null, ok: true })
            continue
          }
          const res = await tr.provider.setStatus(tr.conn, d.remoteId, status)
          if (!res.ok) throw new TrackerError('status_refused', res.reason)
          const rec = await tr.provider.get(tr.conn, d.remoteId)
          // recorded as OUR push, so the change is not read back as somebody else's
          await setLinkData(link.id, mergeSnapshot(tr, link, rec, { lastPushedStatusId: rec.status?.id ?? null, lastPushedAt: new Date().toISOString() }))
          results.push({ key: d.key ?? null, ok: true })
        } catch (err) {
          if (!(err instanceof TrackerError) || err.statusCode === 429 || err.statusCode === 502) throw err
          results.push({ key: d.key ?? null, ok: false, reason: err.message })
          await recordCaseEvent({
            workspaceId,
            caseId: row.id,
            type: 'tracker.push_failed',
            actorName: actor.name,
            message: `Could not ${spec.op === 'comment' ? 'comment on' : `set "${status}" on`} ${tr.provider.label} ${d.key ?? d.title ?? 'record'}: ${err.message}`,
            data: { linkId: link.id, connectorId: tr.row.id, remoteId: d.remoteId },
          })
        }
      }
      // a task whose every record refused did not do its job — the run should say so
      if (results.every((r) => !r.ok)) throw new Error(`tracker ${spec.op} failed on every record: ${results[0]?.reason ?? 'unknown'}`)
      return { caseId: row.id, records: results.length, results }
    }
  }
}
