import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { userName } from '../support/service.js'
import { loadTracker } from './registry.js'
import {
  createRecord,
  linkRecord,
  listLinks,
  listTrackerConnectors,
  refreshLink,
  unlinkRecord,
  type Actor,
} from './service.js'

/**
 * TRACKER_SYNC.md §6.1 — one route set for every tracker provider.
 *
 * Discovery and search run as the CONNECTOR's account, not the caller's, so they
 * can show issues the caller could not open in Jira themselves. They are gated
 * like the writes they exist to serve (editor + `write:support`), not like reads:
 * they are the inside of a create or link dialog, never a way to browse Jira.
 */

const createSchema = z.object({
  connectorId: z.string().uuid(),
  target: z.record(z.unknown()).optional(),
  title: z.string().max(500).optional(),
  /** answers to the target's required fields (Jira: field id → value) */
  fields: z.record(z.unknown()).default({}),
})

const linkSchema = z.object({
  connectorId: z.string().uuid(),
  ref: z.string().trim().min(1).max(2000),
})

const searchQuery = z.object({
  q: z.string().max(2000).default(''),
  advanced: z.enum(['true', 'false']).default('false'),
})

export async function trackerRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]

  const actorOf = async (req: { auth?: { userId?: string } | null }): Promise<Actor> => ({
    id: req.auth?.userId ?? null,
    name: await userName(req.auth?.userId),
  })

  const audit = (req: any, action: string, resourceId: string, metadata: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType: 'support_case',
      resourceId,
      metadata,
      ip: req.ip,
    })

  // ── connectors + discovery ────────────────────────────────────────────────

  app.get('/trackers/connectors', { preHandler: read }, async (req) => ({
    items: await listTrackerConnectors(req.workspaceId!),
  }))

  app.get('/trackers/:connectorId/targets', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const { q } = z.object({ q: z.string().max(200).optional() }).parse(req.query)
    const t = await loadTracker(req.workspaceId!, connectorId)
    return { items: await t.provider.listTargets(t.conn, q) }
  })

  /** `?projectKey=OPS[&issueTypeId=10001]` for Jira — the keys are the provider's */
  app.get('/trackers/:connectorId/targets/describe', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const partial = z.record(z.string().max(200)).parse(req.query)
    const t = await loadTracker(req.workspaceId!, connectorId)
    return t.provider.describeTarget(t.conn, partial)
  })

  app.get('/trackers/:connectorId/search', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const { q, advanced } = searchQuery.parse(req.query)
    const t = await loadTracker(req.workspaceId!, connectorId)
    return { items: await t.provider.search(t.conn, q, { advanced: advanced === 'true' }) }
  })

  // ── case links ────────────────────────────────────────────────────────────

  app.get('/support/cases/:id/trackers', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return { items: await listLinks(req.workspaceId!, id) }
  })

  app.post('/support/cases/:id/trackers', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSchema.parse(req.body)
    const result = await createRecord(app.redis, {
      workspaceId: req.workspaceId!,
      caseId: id,
      connectorId: body.connectorId,
      target: body.target,
      title: body.title,
      fields: body.fields,
      actor: await actorOf(req),
    })
    await audit(req, result.reused ? 'tracker.link' : 'tracker.create', id, {
      connectorId: body.connectorId,
      remoteId: result.link.remoteId,
      key: result.link.key,
      reused: result.reused,
    })
    return reply.status(result.reused ? 200 : 201).send(result)
  })

  app.post('/support/cases/:id/trackers/link', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = linkSchema.parse(req.body)
    const result = await linkRecord({
      workspaceId: req.workspaceId!,
      caseId: id,
      connectorId: body.connectorId,
      ref: body.ref,
      actor: await actorOf(req),
    })
    if (!result.existed) {
      await audit(req, 'tracker.link', id, { connectorId: body.connectorId, remoteId: result.link.remoteId, key: result.link.key })
    }
    return reply.status(result.existed ? 200 : 201).send(result)
  })

  app.post('/support/cases/:id/trackers/:linkId/refresh', { preHandler: write }, async (req) => {
    const { id, linkId } = req.params as { id: string; linkId: string }
    return refreshLink(req.workspaceId!, id, linkId)
  })

  app.delete('/support/cases/:id/trackers/:linkId', { preHandler: write }, async (req, reply) => {
    const { id, linkId } = req.params as { id: string; linkId: string }
    await unlinkRecord(req.workspaceId!, id, linkId, await actorOf(req))
    await audit(req, 'tracker.unlink', id, { linkId })
    return reply.status(204).send()
  })
}
