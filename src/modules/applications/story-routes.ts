import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { hasScope } from '../../plugins/auth.js'
import { rangeSchema } from '../observe/schemas.js'
import {
  addRelation,
  appRelationSet,
  createRelationSchema,
  rejectRelationSchema,
  rejectRelation,
  removeRelation,
} from './relations.js'
import { listEnvironments, loadApplication } from './service.js'
import { appOverview, appStory, storyWindow, type EvidenceLink } from './story.js'

/**
 * docs/APPS.md — the application as a service home.
 *
 *   GET    /applications/:id/overview      the decision overview for one environment
 *   GET    /applications/:id/story         the unified change timeline
 *   GET    /applications/:id/relations     the identity contract (derived + manual)
 *   POST   /applications/:id/relations     add a relationship by hand
 *   POST   /applications/:id/relations/reject   hide a derived relationship
 *   DELETE /applications/:id/relations/:key     remove a manual one / restore a rejected one
 *
 * Reads ride `read:deployments` like every other application read, and anything
 * owned by another module is shown only when the token also holds THAT module's
 * read scope — the calendar's rule: a token that may read deployments still gets
 * a deploy story, and what was left out is said, never silently dropped.
 */

const LINK_SCOPE: Partial<Record<EvidenceLink['to'], string>> = {
  build: 'read:pipelines',
  release: 'read:pipelines',
  ci: 'read:pipelines',
  load_test: 'read:pipelines',
  load_test_run: 'read:pipelines',
  alert: 'read:alerts',
  security_target: 'read:security',
  security_finding: 'read:security',
}

const STORY_SCOPE: Record<string, string | undefined> = {
  build: 'read:pipelines',
  tests: 'read:pipelines',
  scan: 'read:pipelines',
  release: 'read:pipelines',
  load_test: 'read:pipelines',
  alert: 'read:alerts',
  security: 'read:security',
  // the Kubernetes and Cloudflare modules both read under read:infra
  k8s_operation: 'read:infra',
  k8s_event: 'read:infra',
  edge_change: 'read:infra',
}

const MAX_STORY_MS = 31 * 24 * 60 * 60 * 1000

const overviewQuery = z.object({ environmentId: z.string().uuid().optional(), range: rangeSchema.optional() })
const storyQuery = z.object({
  environmentId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  range: rangeSchema.optional(),
})
const relationsQuery = z.object({ environmentId: z.string().uuid().optional() })

export async function appStoryRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]

  const allowed = (req: FastifyRequest, link: EvidenceLink | null) => {
    const scope = link ? LINK_SCOPE[link.to] : undefined
    return !scope || hasScope(req, scope)
  }

  app.get('/applications/:id/overview', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = overviewQuery.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const envs = await listEnvironments(req.workspaceId!, row.id)
    const out = await appOverview(row, envs, q)
    const attention = out.attention.filter((a) => allowed(req, a.link))
    const confidence = out.confidence.filter((c) => allowed(req, c.link))
    const recommendations = out.recommendations.filter((r) => allowed(req, r.link))
    const hidden =
      out.attention.length - attention.length +
      (out.confidence.length - confidence.length) +
      (out.recommendations.length - recommendations.length)
    return {
      ...out,
      attention,
      confidence,
      recommendations,
      gaps: hidden ? [...out.gaps, `${hidden} item${hidden === 1 ? '' : 's'} hidden: this token lacks the scope to read them`] : out.gaps,
    }
  })

  app.get('/applications/:id/story', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = storyQuery.parse(req.query ?? {})
    const window = storyWindow(q)
    if (window.to <= window.from) throw errors.badRequest('invalid_window', '`to` must be after `from`')
    if (Date.parse(window.to) - Date.parse(window.from) > MAX_STORY_MS) {
      window.from = new Date(Date.parse(window.to) - MAX_STORY_MS).toISOString()
    }
    const row = await loadApplication(req.workspaceId!, id)
    const envs = await listEnvironments(req.workspaceId!, row.id)
    const out = await appStory(row, envs, { ...window, ...(q.environmentId ? { environmentId: q.environmentId } : {}) })
    const denied = new Set(Object.entries(STORY_SCOPE).filter(([, s]) => s && !hasScope(req, s)).map(([k]) => k))
    const entries = out.entries.filter((e) => !denied.has(e.kind))
    return {
      ...out,
      entries,
      gaps: denied.size ? [...out.gaps, `Not shown — this token cannot read: ${[...denied].join(', ')}`] : out.gaps,
    }
  })

  app.get('/applications/:id/relations', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = relationsQuery.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const envs = await listEnvironments(req.workspaceId!, row.id)
    return appRelationSet(row, envs, q.environmentId ? { environmentId: q.environmentId } : {})
  })

  const audit = (req: FastifyRequest, action: string, appId: string, metadata: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'application',
      resourceId: appId,
      metadata,
      ip: req.ip,
    })

  app.post('/applications/:id/relations', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createRelationSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const envs = await listEnvironments(req.workspaceId!, row.id)
    const rel = await addRelation(row, envs, body, req.auth!.userId)
    await audit(req, 'application.relation_add', row.id, { kind: body.kind, entityType: body.entityType, entityId: body.entityId })
    return reply.status(201).send(rel)
  })

  app.post('/applications/:id/relations/reject', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = rejectRelationSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const envs = await listEnvironments(req.workspaceId!, row.id)
    await rejectRelation(row, envs, body.key, req.auth!.userId)
    await audit(req, 'application.relation_reject', row.id, { key: body.key })
    return reply.status(204).send()
  })

  app.delete('/applications/:id/relations/:key', { preHandler: write }, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string }
    const row = await loadApplication(req.workspaceId!, id)
    await removeRelation(row, decodeURIComponent(key))
    await audit(req, 'application.relation_remove', row.id, { key })
    return reply.status(204).send()
  })
}
