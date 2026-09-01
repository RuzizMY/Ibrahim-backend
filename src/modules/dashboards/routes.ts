import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dashboardEmbeds, dashboardGrants, dashboards } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { loadCatalog } from '../analytics/plan.js'
import {
  instantiateTemplate,
  instantiateTemplateSchema,
  listTemplates,
  loadTemplate,
} from './templates.js'
import {
  createVersionSchema,
  dashboardDefinition,
  diffDefinitions,
  listVersions,
  loadVersion,
  publishVersion,
  recordVersion,
  restoreVersionSchema,
  serializeVersion,
  type DashboardDefinition,
} from './versions.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { getMemberRole } from '../../plugins/auth.js'
import { vault } from '../../lib/vault.js'
import { serializeVizData } from '../visualizations/service.js'
import {
  atLeast,
  listGrants,
  requireDashboardAccess,
  resolveAccessFrom,
  type AccessSubject,
  type DashboardAccess,
} from './access.js'
import {
  createEmbedSchema,
  dropSigningKey,
  loadEmbed,
  mintEmbedToken,
  newSigningKey,
  patchEmbedSchema,
  putSigningKey,
  type EmbedRow,
} from './embed.js'
import {
  annotationsQuerySchema,
  createDashboardSchema,
  createGrantSchema,
  panelDataBodySchema,
  patchDashboardSchema,
  previewTokenSchema,
  type DashboardFilterDef,
  type DashboardPageDef,
} from './schemas.js'
import {
  compilePages,
  createDashboard,
  filterOptions,
  flattenPages,
  listAnnotations,
  loadDashboard,
  newShareToken,
  panelData,
  validatePanelRefs,
  withDerivedPanels,
  type DashboardRow,
} from './service.js'

/** Dashboards CRUD, per-panel data, annotations, share links, export stub (§10.2). */

const listQuerySchema = z.object({
  tag: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

export const serializeDashboard = (row: DashboardRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  description: row.description,
  tags: row.tags,
  variables: row.variables,
  panels: row.panels,
  // PLAN_12 D3 — pages are always present in a response, compiled from the
  // legacy single-grid shape when the row predates them, so no client has to
  // carry two readers.
  pages: compilePages(row),
  filters: row.filters,
  refreshInterval: row.refreshInterval,
  timeRange: row.timeRange,
  shared: row.shareToken !== null,
  /** PLAN_12 D6 — null ⇒ never published; share links and embeds serve the row */
  publishedVersion: row.publishedVersion,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/**
 * PLAN_12 D3 — a filter's scope must name something that exists. A filter
 * scoped to a deleted page or a panel that moved is not a narrower filter, it
 * is a filter that silently reaches nothing, which reads on the dashboard as
 * "the control does not work".
 */
function validateFilterRefs(filters: DashboardFilterDef[], pages: DashboardPageDef[]): void {
  const pageIds = new Set(pages.map((page) => page.id))
  const panelIds = new Set(pages.flatMap((page) => page.panels.map((panel) => panel.id)))
  for (const filter of filters) {
    if (filter.scope.type === 'page' && !pageIds.has(filter.scope.pageId)) {
      throw errors.badRequest('unknown_page', `Filter "${filter.label}" is scoped to a page that does not exist`)
    }
    if (filter.scope.type === 'panels') {
      const missing = filter.scope.panelIds.filter((panelId) => !panelIds.has(panelId))
      if (missing.length > 0) {
        throw errors.badRequest(
          'unknown_panel',
          `Filter "${filter.label}" is scoped to ${missing.length} panel(s) that are not on this dashboard`,
        )
      }
    }
  }
}

/** Panels referencing a stored viz must point at one that exists in-workspace. */
export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:dashboards')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:dashboards')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'dashboard',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /**
   * PLAN_12 D4 — who is asking. The role is the one the auth plugin already
   * resolved for this request, so the grant check and the route guard can never
   * disagree about it.
   */
  const subjectOf = (req: {
    workspaceId?: string | null
    auth: { userId: string } | null
    memberRole: string | null
  }): AccessSubject => ({
    workspaceId: req.workspaceId!,
    userId: req.auth!.userId,
    role: (req.memberRole ?? 'viewer') as AccessSubject['role'],
  })

  app.get('/dashboards', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(dashboards.workspaceId, req.workspaceId!)]
    if (query.tag) conds.push(sql`${query.tag} = ANY(${dashboards.tags})`)
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(dashboards.createdAt, c.createdAt), and(eq(dashboards.createdAt, c.createdAt), lt(dashboards.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(dashboards)
      .where(and(...conds))
      .orderBy(desc(dashboards.createdAt), desc(dashboards.id))
      .limit(query.limit + 1)

    // One query for every grant in the workspace, then one decision per row —
    // a restricted dashboard must not appear in a list the caller cannot open,
    // and a grant lookup per dashboard would be a page of round trips.
    const subject = subjectOf(req)
    const grants = await db
      .select()
      .from(dashboardGrants)
      .where(eq(dashboardGrants.workspaceId, req.workspaceId!))
    const visible = rows.filter((row) => resolveAccessFrom(row, subject, grants) !== null)

    const page = toPage(visible, query.limit)
    return {
      items: page.items.map((row) => ({
        ...serializeDashboard(row),
        access: resolveAccessFrom(row, subject, grants),
      })),
      nextCursor: page.nextCursor,
    }
  })

  app.post('/dashboards', { preHandler: write }, async (req, reply) => {
    const body = createDashboardSchema.parse(req.body)
    // creation lives in the service so the assistant's approved action (PLAN_9 N6)
    // runs exactly this code path, guards included
    const row = await createDashboard({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }, body)
    return reply.status(201).send(serializeDashboard(row))
  })

  app.get('/dashboards/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    const access = await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    // The caller is told what they hold, so the studio can offer Edit only to
    // someone who would not be refused when they pressed it.
    return { ...serializeDashboard(dashboard), access }
  })

  app.patch('/dashboards/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchDashboardSchema.parse(req.body)
    const existing = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(existing, subjectOf(req), 'edit')
    // `panels` is derived from `pages` on the way in, so a paged dashboard has
    // one definition of a panel and one flattened view of it — never two.
    const values = withDerivedPanels(body)
    if (values.panels) await validatePanelRefs(req.workspaceId!, values.panels)
    if (body.filters) validateFilterRefs(body.filters, compilePages({ ...existing, ...values }))
    if (Object.keys(body).length === 0) return serializeDashboard(existing)
    const [row] = await db
      .update(dashboards)
      .set(values)
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dashboard.update', id, { fields: Object.keys(body) })
    return serializeDashboard(row ?? existing)
  })

  app.delete('/dashboards/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await loadDashboard(req.workspaceId!, id)
    // Deleting is an admin act on the dashboard: an editor may change what a
    // dashboard says, not whether it exists for everyone it was shared with.
    await requireDashboardAccess(existing, subjectOf(req), 'admin')
    await db.delete(dashboards).where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
    await audit(req, 'dashboard.delete', id)
    return reply.status(204).send()
  })

  // §10.2 per-panel data — the UI fetches every panel in parallel (NFR 7.1)
  app.post('/dashboards/:id/panels/:panelId/data', { preHandler: read }, async (req) => {
    const { id, panelId } = req.params as { id: string; panelId: string }
    const body = panelDataBodySchema.parse(req.body ?? {})
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    const result = await panelData(app.redis, req.workspaceId!, dashboard, panelId, body.variables, {
      security: { userId: req.auth!.userId, role: (req.memberRole ?? null) as never },
      timeRange: body.timeRange,
      page: body.page,
      filters: body.filters,
      crossFilters: body.crossFilters,
      drill: body.drill,
      userId: req.auth!.userId,
    })
    return serializeVizData(result)
  })

  // §12 — what a filter control offers. Distinct values (or bounds) come from
  // the planner, so nobody maintains a value list by hand.
  app.get('/dashboards/:id/filters/:filterId/values', { preHandler: read }, async (req) => {
    const { id, filterId } = req.params as { id: string; filterId: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    const def = ((dashboard.filters as DashboardFilterDef[]) ?? []).find((f) => f.id === filterId)
    if (!def) throw errors.notFound('filter', filterId)
    return filterOptions(app.redis, req.workspaceId!, def, {
      userId: req.auth!.userId,
      role: (req.memberRole ?? null) as never,
    })
  })

  // ── PLAN_12 D6 §24 — templates ────────────────────────────────────────────

  /**
   * The catalogue. A template names ROLES, not columns, which is what lets one
   * Sales template work over anybody's schema — the caller says which of their
   * fields plays which part.
   */
  app.get('/dashboard-templates', { preHandler: read }, async () => ({ items: listTemplates() }))

  app.post('/dashboard-templates/:key/instantiate', { preHandler: write }, async (req, reply) => {
    const { key } = req.params as { key: string }
    const body = instantiateTemplateSchema.parse(req.body)
    const template = loadTemplate(key)
    // The caller's OWN catalog, already masked by D5 — a template must never be
    // the route by which somebody reaches a column a policy hid from them.
    const catalog = await loadCatalog(req.workspaceId!, body.datasetId, {
      userId: req.auth!.userId,
      role: (req.memberRole ?? null) as never,
    })
    const available = new Map(
      [...catalog.fields.entries()]
        .filter(([fieldKey]) => !catalog.masked.has(fieldKey))
        .map(([fieldKey, field]) => [fieldKey, { kind: field.kind }] as const),
    )
    const input = instantiateTemplate({
      template,
      datasetId: body.datasetId,
      bindings: body.bindings,
      name: body.name,
      available,
    })
    // Straight back through the same validator a hand-built dashboard passes:
    // a template that produced something `POST /dashboards` would reject is a
    // bug in the template, and it should surface here rather than be stored.
    const parsed = createDashboardSchema.parse(input)
    const row = await createDashboard({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }, parsed)
    await audit(req, 'dashboard.template.instantiate', row.id, { template: key, datasetId: body.datasetId })
    return reply.status(201).send(serializeDashboard(row))
  })

  // ── PLAN_12 D6 §25 — versions, publish, rollback ──────────────────────────

  app.get('/dashboards/:id/versions', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    const rows = await listVersions(req.workspaceId!, id)
    return { items: rows.map((row) => serializeVersion(row)), publishedVersion: dashboard.publishedVersion }
  })

  app.get('/dashboards/:id/versions/:version', { preHandler: read }, async (req) => {
    const { id, version } = req.params as { id: string; version: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    return serializeVersion(await loadVersion(req.workspaceId!, id, Number(version)), true)
  })

  /**
   * Snapshot the current state. Deliberate, because the studio autosaves and a
   * version per debounce would bury the ones that mean something.
   */
  app.post('/dashboards/:id/versions', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createVersionSchema.parse(req.body ?? {})
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'edit')
    const row = await recordVersion({ dashboard, note: body.note, actorId: req.auth!.userId })
    await audit(req, 'dashboard.version.create', id, { version: row.version })
    return reply.status(201).send(serializeVersion(row))
  })

  /**
   * Diff two versions, or a version against what is live now (`to=current`).
   * Structural, not textual: a reader wants "the revenue panel moved to
   * Finance", not a JSON hunk.
   */
  app.get('/dashboards/:id/versions/:from/diff/:to', { preHandler: read }, async (req) => {
    const { id, from, to } = req.params as { id: string; from: string; to: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    const left = (await loadVersion(req.workspaceId!, id, Number(from))).definition as DashboardDefinition
    const right =
      to === 'current'
        ? dashboardDefinition(dashboard)
        : ((await loadVersion(req.workspaceId!, id, Number(to))).definition as DashboardDefinition)
    return { from: Number(from), to, diff: diffDefinitions(left, right) }
  })

  /**
   * Roll back. The CURRENT state is recorded first, so a restore is itself
   * undoable — the mistake this exists to fix should not be reachable twice.
   */
  app.post('/dashboards/:id/versions/:version/restore', { preHandler: write }, async (req) => {
    const { id, version } = req.params as { id: string; version: string }
    const body = restoreVersionSchema.parse(req.body ?? {})
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'edit')
    const target = await loadVersion(req.workspaceId!, id, Number(version))
    await recordVersion({
      dashboard,
      note: body.note || `before restoring v${version}`,
      actorId: req.auth!.userId,
      force: true,
    })
    const definition = target.definition as DashboardDefinition
    const [row] = await db
      .update(dashboards)
      .set({
        name: definition.name,
        description: definition.description,
        tags: definition.tags,
        variables: definition.variables,
        pages: definition.pages,
        panels: flattenPages(definition.pages),
        filters: definition.filters,
        refreshInterval: definition.refreshInterval,
        timeRange: definition.timeRange,
      })
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dashboard.version.restore', id, { version: Number(version) })
    return serializeDashboard(row ?? dashboard)
  })

  /**
   * Publish (§36 item 17). Snapshots the current state when it is not already a
   * version, marks it published and archives whatever was published before.
   * From here on a share link and a signed embed serve THIS, while members keep
   * seeing the live row — publishing is for the audience outside the workspace.
   */
  app.post('/dashboards/:id/publish', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = createVersionSchema.parse(req.body ?? {})
    const dashboard = await loadDashboard(req.workspaceId!, id)
    // Publishing decides what people outside the workspace see, which is more
    // than editing what it says — so it is the dashboard's admin act.
    await requireDashboardAccess(dashboard, subjectOf(req), 'admin')
    const snapshot = await recordVersion({ dashboard, note: body.note || 'published', actorId: req.auth!.userId })
    const published = await publishVersion(req.workspaceId!, id, snapshot.version)
    await audit(req, 'dashboard.publish', id, { version: published.version })
    return serializeVersion(published)
  })

  /** Stop serving a published version — external readers fall back to the live row. */
  app.delete('/dashboards/:id/publish', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'admin')
    const [row] = await db
      .update(dashboards)
      .set({ publishedVersion: null })
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dashboard.unpublish', id, { version: dashboard.publishedVersion })
    return serializeDashboard(row ?? dashboard)
  })

  // ── PLAN_12 D4 §17 — grants ───────────────────────────────────────────────

  /**
   * Managing who a dashboard is shared with is an admin act ON THAT DASHBOARD,
   * not a workspace-admin one: the person who made it can share it without
   * being able to administer anything else.
   */
  const requireAdminOf = async (req: Parameters<typeof subjectOf>[0], id: string): Promise<DashboardRow> => {
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'admin')
    return dashboard
  }

  const serializeGrant = (row: typeof dashboardGrants.$inferSelect) => ({
    id: row.id,
    dashboardId: row.dashboardId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    access: row.access,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  })

  app.get('/dashboards/:id/grants', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    // Anyone who can open the dashboard may see who else it reaches — a share
    // list nobody can read is a share list nobody audits.
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    const rows = await listGrants(req.workspaceId!, id)
    return { items: rows.map(serializeGrant) }
  })

  app.post('/dashboards/:id/grants', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await requireAdminOf(req, id)
    const body = createGrantSchema.parse(req.body)

    if (body.subjectType === 'workspace' && body.subjectId !== req.workspaceId) {
      throw errors.badRequest('wrong_workspace', 'a workspace grant must name this workspace')
    }
    if (body.subjectType === 'user') {
      // Granting to somebody outside the workspace would create a row that can
      // never resolve to access, because the role half of the intersection is
      // missing. Refuse it rather than store a share that does nothing.
      const role = await getMemberRole(req.workspaceId!, body.subjectId)
      if (!role) throw errors.badRequest('not_a_member', 'That person is not a member of this workspace')
    }

    const [row] = await db
      .insert(dashboardGrants)
      .values({
        workspaceId: req.workspaceId!,
        dashboardId: id,
        subjectType: body.subjectType,
        subjectId: body.subjectId,
        access: body.access,
        createdBy: req.auth!.userId,
      })
      .onConflictDoUpdate({
        target: [dashboardGrants.dashboardId, dashboardGrants.subjectType, dashboardGrants.subjectId],
        set: { access: body.access },
      })
      .returning()
    if (!row) throw errors.internal('grant insert failed')
    await audit(req, 'dashboard.grant', id, { subjectType: row.subjectType, subjectId: row.subjectId, access: row.access })
    return reply.status(201).send(serializeGrant(row))
  })

  app.delete('/dashboards/:id/grants/:grantId', { preHandler: write }, async (req, reply) => {
    const { id, grantId } = req.params as { id: string; grantId: string }
    await requireAdminOf(req, id)
    const [existing] = await db
      .select()
      .from(dashboardGrants)
      .where(and(eq(dashboardGrants.id, grantId), eq(dashboardGrants.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.dashboardId !== id) throw errors.notFound('grant', grantId)
    await db.delete(dashboardGrants).where(eq(dashboardGrants.id, grantId))
    await audit(req, 'dashboard.grant.revoke', id, { subjectType: existing.subjectType, subjectId: existing.subjectId })
    return reply.status(204).send()
  })

  // ── PLAN_12 D4 §18 — embeds ───────────────────────────────────────────────

  const serializeEmbed = (row: EmbedRow) => ({
    id: row.id,
    dashboardId: row.dashboardId,
    name: row.name,
    options: row.options,
    revokedAt: row.revokedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    // Where the host points its iframe. The token goes in the fragment so it
    // never lands in a server log or a Referer header.
    url: `${config.PUBLIC_URL.replace(/\/$/, '')}/embed/dashboards`,
  })

  app.get('/dashboards/:id/embeds', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await requireAdminOf(req, id)
    const rows = await db
      .select()
      .from(dashboardEmbeds)
      .where(and(eq(dashboardEmbeds.workspaceId, req.workspaceId!), eq(dashboardEmbeds.dashboardId, id)))
      .orderBy(desc(dashboardEmbeds.createdAt))
    return { items: rows.map(serializeEmbed) }
  })

  /** The signing key is returned ONCE, the way an API token is. */
  app.post('/dashboards/:id/embeds', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await requireAdminOf(req, id)
    const body = createEmbedSchema.parse(req.body)
    const [row] = await db
      .insert(dashboardEmbeds)
      .values({
        workspaceId: req.workspaceId!,
        dashboardId: id,
        name: body.name,
        options: body.options,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('embed insert failed')
    const signingKey = newSigningKey()
    await putSigningKey(req.workspaceId!, row.id, signingKey)
    await audit(req, 'dashboard.embed.create', id, { embedId: row.id, name: row.name })
    return reply.status(201).send({ ...serializeEmbed(row), signingKey })
  })

  app.patch('/dashboards/:id/embeds/:embedId', { preHandler: write }, async (req) => {
    const { id, embedId } = req.params as { id: string; embedId: string }
    await requireAdminOf(req, id)
    const existing = await loadEmbed(req.workspaceId!, embedId)
    if (existing.dashboardId !== id) throw errors.notFound('embed', embedId)
    const body = patchEmbedSchema.parse(req.body)
    const [row] = await db
      .update(dashboardEmbeds)
      .set(body)
      .where(eq(dashboardEmbeds.id, embedId))
      .returning()
    await audit(req, 'dashboard.embed.update', id, { embedId, fields: Object.keys(body) })
    return serializeEmbed(row ?? existing)
  })

  /**
   * Revoking stamps the row and drops the key. Every token already minted stops
   * verifying at once — which is the only revocation worth the name, since we
   * cannot recall a token that is sitting in someone else's page.
   */
  app.delete('/dashboards/:id/embeds/:embedId', { preHandler: write }, async (req, reply) => {
    const { id, embedId } = req.params as { id: string; embedId: string }
    await requireAdminOf(req, id)
    const existing = await loadEmbed(req.workspaceId!, embedId)
    if (existing.dashboardId !== id) throw errors.notFound('embed', embedId)
    await db
      .update(dashboardEmbeds)
      .set({ revokedAt: new Date().toISOString() })
      .where(eq(dashboardEmbeds.id, embedId))
    await dropSigningKey(embedId)
    await audit(req, 'dashboard.embed.revoke', id, { embedId })
    return reply.status(204).send()
  })

  /** A short-lived token so the studio can preview the embed as a viewer sees it. */
  app.post('/dashboards/:id/embeds/:embedId/preview-token', { preHandler: write }, async (req) => {
    const { id, embedId } = req.params as { id: string; embedId: string }
    await requireAdminOf(req, id)
    const embed = await loadEmbed(req.workspaceId!, embedId)
    if (embed.dashboardId !== id) throw errors.notFound('embed', embedId)
    if (embed.revokedAt) throw errors.badRequest('embed_revoked', 'This embed has been revoked')
    const body = previewTokenSchema.parse(req.body ?? {})
    const secret = await vault.get('dashboard_embed', embedId, 'signingKey')
    if (!secret) throw errors.badRequest('missing_key', 'This embed has no signing key')
    const token = mintEmbedToken(embedId, secret, { ttlSeconds: body.ttlSeconds, filters: body.filters })
    return { token, expiresIn: body.ttlSeconds }
  })

  // §10.2 annotations: deployment + alert events in range (alerts-only until plan 10)
  app.get('/dashboards/:id/annotations', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = annotationsQuerySchema.parse(req.query)
    const dashboard = await loadDashboard(req.workspaceId!, id)
    await requireDashboardAccess(dashboard, subjectOf(req), 'view')
    return { items: await listAnnotations(req.workspaceId!, query.from, query.to) }
  })

  // §10.2 share link — regenerating rotates the token, revoking the old link
  app.post('/dashboards/:id/share', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const dashboard = await loadDashboard(req.workspaceId!, id)
    // A public link hands the dashboard to anyone holding the URL — further
    // than any grant reaches, so it takes the highest access on the dashboard.
    await requireDashboardAccess(dashboard, subjectOf(req), 'admin')
    const token = newShareToken()
    await db
      .update(dashboards)
      .set({ shareToken: token })
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
    await audit(req, 'dashboard.share', id)
    return { url: `${config.PUBLIC_URL}/shared/dashboards/${token}`, token }
  })
}
