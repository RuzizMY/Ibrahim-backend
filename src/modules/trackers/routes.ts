import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { applySecretWrites, parseConfig } from '../data-sources/service.js'
import { CASE_STATUSES } from '../support/schemas.js'
import { parseSync, syncSettingsSchema } from './mapping.js'
import { TrackerError } from './provider.js'
import { reconcileConnector } from './sync.js'
import { ensureWebhookToken, pendingHandshake, trackerWebhookRoutes, webhookUrl } from './webhook.js'
import { userName } from '../support/service.js'
import { loadTracker } from './registry.js'
import { getCasePostmortem, previewCasePostmortem, publishCasePostmortem } from './postmortem.js'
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
  // the inbound door — its own plugin, so its raw-body parser stays in its own scope
  await app.register(trackerWebhookRoutes)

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

  /** `?projectKey=OPS[&issueTypeId=10001]` for Jira, `?dataSourceId=…` for Notion, `?listId=…` for ClickUp — the keys are the provider's */
  app.get('/trackers/:connectorId/targets/describe', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const partial = z.record(z.string().max(200)).parse(req.query)
    const t = await loadTracker(req.workspaceId!, connectorId)
    return t.provider.describeTarget(t.conn, partial)
  })

  /**
   * Change the REMOTE's schema so a target can take records (Notion: add the
   * "Ibrahim case" URL property). A write to somebody else's database, so it is
   * its own audited action behind its own button — never a side effect of create.
   */
  app.post('/trackers/:connectorId/targets/prepare', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const partial = z.record(z.string().max(200)).parse(req.body ?? {})
    const t = await loadTracker(req.workspaceId!, connectorId)
    if (!t.provider.prepareTarget) {
      throw errors.badRequest('prepare_unsupported', `A ${t.provider.label} target needs no preparation`)
    }
    const described = await t.provider.prepareTarget(t.conn, partial)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'tracker.target_prepare',
      resourceType: 'data_source',
      resourceId: connectorId,
      metadata: { provider: t.kind, target: partial },
      ip: req.ip,
    })
    return described
  })

  /**
   * Per-target settings (Notion: property roles). The provider validates them
   * against the remote and answers config keys; they are written through the
   * connector's own schema, so this is the same edit `PATCH /data-sources/:id`
   * makes — with the one check that route cannot do.
   */
  app.put('/trackers/:connectorId/targets/settings', { preHandler: [...write, app.requireScope('write:connectors')] }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const t = await loadTracker(req.workspaceId!, connectorId)
    if (!t.provider.targetSettings) {
      throw errors.badRequest('settings_unsupported', `A ${t.provider.label} target has no settings`)
    }
    const patch = await t.provider.targetSettings(t.conn, req.body)
    const config = parseConfig(t.row.type, { ...(t.row.config as Record<string, unknown>), ...patch })
    await db
      .update(dataSources)
      .set({ config })
      .where(and(eq(dataSources.id, connectorId), eq(dataSources.workspaceId, req.workspaceId!)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'tracker.target_settings',
      resourceType: 'data_source',
      resourceId: connectorId,
      metadata: { provider: t.kind, keys: Object.keys(patch) },
      ip: req.ip,
    })
    // the body's string keys are the partial target (Notion: `dataSourceId`)
    const partial = Object.fromEntries(
      Object.entries((req.body ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'),
    )
    return t.provider.describeTarget({ ...t.conn, config }, partial)
  })

  app.get('/trackers/:connectorId/search', { preHandler: write }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const { q, advanced } = searchQuery.parse(req.query)
    const t = await loadTracker(req.workspaceId!, connectorId)
    return { items: await t.provider.search(t.conn, q, { advanced: advanced === 'true' }) }
  })

  // ── two-way sync (§7) ─────────────────────────────────────────────────────

  const manage: preHandlerHookHandler[] = [...write, app.requireScope('write:connectors')]

  /** Everything the sync panel shows: the settings, what they can map to, and the webhook's state. */
  app.get('/trackers/:connectorId/sync', { preHandler: manage }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const t = await loadTracker(req.workspaceId!, connectorId)
    const token = await ensureWebhookToken(req.workspaceId!, connectorId, t.conn.secrets)
    // statuses come from the DEFAULT target; a connector without one maps by typing names
    const target = t.provider.defaultTarget(t.conn)
    let statuses: Array<{ id: string; name: string; category: string }> = []
    let statusesError: string | null = null
    if (target) {
      try {
        statuses = await t.provider.statuses(t.conn, target)
      } catch (err) {
        if (!(err instanceof TrackerError)) throw err
        statusesError = err.message
      }
    }
    return {
      provider: t.kind,
      settings: parseSync(t.conn.config.sync),
      caseStatuses: CASE_STATUSES,
      statuses,
      statusesError,
      hasDefaultTarget: target !== null,
      webhook: {
        url: webhookUrl(connectorId, token),
        /** a secret is PRESENT — its value never leaves the vault */
        signed: !!t.conn.secrets.webhookSecret,
        canRegister: typeof t.provider.webhook.register === 'function',
        hasHandshake: typeof t.provider.webhook.handshake === 'function',
        /** Notion's verification token, for the few minutes after it arrived */
        handshakeToken: await pendingHandshake(app.redis, connectorId),
      },
    }
  })

  app.put('/trackers/:connectorId/sync', { preHandler: manage }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const settings = syncSettingsSchema.parse(req.body)
    const t = await loadTracker(req.workspaceId!, connectorId)
    const config = parseConfig(t.row.type, { ...(t.row.config as Record<string, unknown>), sync: JSON.stringify(settings) })
    await db
      .update(dataSources)
      .set({ config })
      .where(and(eq(dataSources.id, connectorId), eq(dataSources.workspaceId, req.workspaceId!)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'tracker.sync_settings',
      resourceType: 'data_source',
      resourceId: connectorId,
      metadata: { provider: t.kind, mode: settings.mode, onDone: settings.onDone, mapped: Object.keys(settings.statusOut).length + Object.keys(settings.statusIn).length },
      ip: req.ip,
    })
    return { settings }
  })

  /** Create the subscription through the tracker's own API (ClickUp) and keep the secret it answers with. */
  app.post('/trackers/:connectorId/webhook/register', { preHandler: manage }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    const t = await loadTracker(req.workspaceId!, connectorId)
    if (!t.provider.webhook.register) {
      throw errors.badRequest('register_unsupported', `A ${t.provider.label} webhook is set up in ${t.provider.label} itself`)
    }
    const token = await ensureWebhookToken(req.workspaceId!, connectorId, t.conn.secrets)
    const result = await t.provider.webhook.register(t.conn, webhookUrl(connectorId, token))
    await applySecretWrites(req.workspaceId!, connectorId, result.secrets)
    const config = parseConfig(t.row.type, { ...(t.row.config as Record<string, unknown>), ...result.config })
    await db
      .update(dataSources)
      .set({ config })
      .where(and(eq(dataSources.id, connectorId), eq(dataSources.workspaceId, req.workspaceId!)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'tracker.webhook_register',
      resourceType: 'data_source',
      resourceId: connectorId,
      metadata: { provider: t.kind },
      ip: req.ip,
    })
    return { signed: true }
  })

  /** Run this connector's reconcile now — the "Sync now" button, and the only way in a hurry under `poll`. */
  app.post('/trackers/:connectorId/reconcile', { preHandler: manage }, async (req) => {
    const { connectorId } = req.params as { connectorId: string }
    await loadTracker(req.workspaceId!, connectorId)
    return reconcileConnector(app.redis, req.workspaceId!, connectorId)
  })

  // ── postmortem publish (NOTION.md §8) ─────────────────────────────────────

  app.get('/support/cases/:id/postmortem', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return getCasePostmortem(req.workspaceId!, id)
  })

  /** exactly what a publish would write, as markdown — nothing leaves Ibrahim */
  app.get('/support/cases/:id/postmortem/preview', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const { connectorId } = z.object({ connectorId: z.string().uuid() }).parse(req.query)
    return previewCasePostmortem(req.workspaceId!, id, connectorId)
  })

  app.post('/support/cases/:id/postmortem', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { connectorId } = z.object({ connectorId: z.string().uuid() }).parse(req.body)
    const result = await publishCasePostmortem(app.redis, { workspaceId: req.workspaceId!, caseId: id, connectorId, actor: await actorOf(req) })
    await audit(req, result.republished ? 'postmortem.republish' : 'postmortem.publish', id, { connectorId, url: result.postmortem.url, version: result.postmortem.version })
    return reply.status(result.republished ? 200 : 201).send(result)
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
