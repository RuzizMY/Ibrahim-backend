import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import type { ModuleKey } from '../../lib/modules.js'
import { canRead } from '../teams/gate.js'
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
import { assertAppWritable } from './environments.js'
import { applyLoadTestGate, loadTestSetup } from './loadtest-setup.js'
import { SCAN_LEVELS, applySafetySetup, planSafetySetup, type SafetyCheck } from './safety-setup.js'

/**
 * docs/APPS.md — the application as a service home.
 *
 *   GET    /applications/:id/overview      the decision overview for one environment
 *   GET    /applications/:id/story         the unified change timeline
 *   GET    /applications/:id/relations     the identity contract (derived + manual)
 *   POST   /applications/:id/relations     add a relationship by hand
 *   POST   /applications/:id/relations/reject   hide a derived relationship
 *   DELETE /applications/:id/relations/:key     remove a manual one / restore a rejected one
 *   GET    /applications/:id/safety-setup/:check   preview adding tests / a security scan to the pipeline
 *   POST   /applications/:id/safety-setup/:check   apply that preview (409 `pipeline_changed` when it moved)
 *   GET    /applications/:id/load-test-setup       a proposed first load test (target, pages, gentle load)
 *   POST   /applications/:id/load-test-setup/gate  run a load test after every deploy to a test environment
 *
 * Reads ride `read:deployments` like every other application read, and anything
 * owned by another module is shown only when the token also holds THAT module's
 * read scope — the calendar's rule: a token that may read deployments still gets
 * a deploy story, and what was left out is said, never silently dropped.
 */

/** [token scope, module] — docs/TEAMS.md §6.2: an item is shown only when both allow it */
const LINK_SCOPE: Partial<Record<EvidenceLink['to'], [string, ModuleKey]>> = {
  build: ['read:pipelines', 'apps'],
  release: ['read:pipelines', 'apps'],
  ci: ['read:pipelines', 'apps'],
  load_test: ['read:pipelines', 'testing'],
  load_test_run: ['read:pipelines', 'testing'],
  alert: ['read:alerts', 'alerts'],
  security_target: ['read:security', 'security'],
  security_finding: ['read:security', 'security'],
}

const STORY_SCOPE: Record<string, [string, ModuleKey] | undefined> = {
  build: ['read:pipelines', 'apps'],
  tests: ['read:pipelines', 'apps'],
  scan: ['read:pipelines', 'apps'],
  release: ['read:pipelines', 'apps'],
  load_test: ['read:pipelines', 'testing'],
  alert: ['read:alerts', 'alerts'],
  security: ['read:security', 'security'],
  // the Kubernetes and Cloudflare modules both read under read:infra
  k8s_operation: ['read:infra', 'kubernetes'],
  k8s_event: ['read:infra', 'kubernetes'],
  edge_change: ['read:infra', 'cloudflare'],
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
    return !scope || canRead(req, scope[0], scope[1])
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
      gaps: hidden ? [...out.gaps, `${hidden} item${hidden === 1 ? '' : 's'} hidden: your access does not include them`] : out.gaps,
    }
  })

  // ---- release readiness setup (safety-setup.ts) ------------------------------------------
  // the same gates as the pipeline canvas save (`PUT /applications/:id/pipeline`)
  const setupParams = z.object({ id: z.string().uuid(), check: z.enum(['tests', 'scan']) })
  const setupQuery = z.object({ level: z.enum(SCAN_LEVELS as unknown as ['warn', 'high', 'critical']).optional() })
  const setupBody = z.object({ hash: z.string().min(1).max(200), level: z.enum(SCAN_LEVELS as unknown as ['warn', 'high', 'critical']).optional() })

  app.get('/applications/:id/safety-setup/:check', { preHandler: read }, async (req) => {
    const { id, check } = setupParams.parse(req.params)
    const q = setupQuery.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    return planSafetySetup(row, check as SafetyCheck, q.level ?? 'warn')
  })

  app.post('/applications/:id/safety-setup/:check', { preHandler: write }, async (req) => {
    const { id, check } = setupParams.parse(req.params)
    const body = setupBody.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const result = await applySafetySetup(row, check as SafetyCheck, body)
    if (result.applied) {
      await audit(req, 'application.safety_setup', row.id, { check, ...(check === 'scan' ? { level: body.level ?? 'warn' } : {}) })
    }
    return result
  })

  // creating and running the test stays on /performance/tests — this only proposes one
  app.get('/applications/:id/load-test-setup', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    return loadTestSetup(row, await listEnvironments(req.workspaceId!, row.id))
  })

  app.post('/applications/:id/load-test-setup/gate', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = z.object({ testId: z.string().uuid(), environmentId: z.string().uuid(), hash: z.string().min(1).max(200) }).parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const env = (await listEnvironments(req.workspaceId!, row.id)).find((e) => e.id === body.environmentId)
    if (!env) throw errors.notFound('Environment', body.environmentId)
    const result = await applyLoadTestGate(row, env, body)
    if (result.status === 'updated') await audit(req, 'application.load_test_gate', row.id, { testId: body.testId, environment: env.slot })
    return result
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
    const denied = new Set(Object.entries(STORY_SCOPE).filter(([, s]) => s && !canRead(req, s[0], s[1])).map(([k]) => k))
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
