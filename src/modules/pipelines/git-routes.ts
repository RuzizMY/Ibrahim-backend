import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { gitConnections, projects } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { getGitDriver } from './providers.js'
import { createGitConnectionSchema } from './schemas.js'
import { driverForConnection, loadConnection, type GitConnectionRow } from './service.js'
import { canManageHooks, publicUrlCheck, readWebhookStatus } from './webhook-setup.js'
import { config } from '../../config.js'

/** Git connections (§12.1–12.2, plan 09 task 1). Token write-only → vault. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** one provider call per project, so the check stays bounded */
const WEBHOOK_CHECK_MAX_PROJECTS = 25

const serialize = (row: GitConnectionRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  provider: row.provider,
  authType: row.authType,
  accountLogin: row.accountLogin,
  scopes: row.scopes,
  baseUrl: row.baseUrl,
  installationId: row.installationId,
  // §3.3 mask — plaintext never leaves the vault; an App connection stores none at all
  token: { set: row.authType !== 'app' },
  manageUrl: row.installationId ? `https://github.com/settings/installations/${row.installationId}` : null,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function gitConnectionRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]

  app.get('/git-connections', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(gitConnections.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(gitConnections.createdAt, c.createdAt),
          and(eq(gitConnections.createdAt, c.createdAt), lt(gitConnections.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(gitConnections)
      .where(and(...conds))
      .orderBy(desc(gitConnections.createdAt), desc(gitConnections.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serialize), nextCursor: page.nextCursor }
  })

  app.post('/git-connections', { preHandler: write }, async (req, reply) => {
    const body = createGitConnectionSchema.parse(req.body)
    // validate the token before storing anything — also resolves accountLogin
    const username = body.provider === 'bitbucket' ? body.username : undefined
    const probe = getGitDriver(body.provider, body.token, body.baseUrl, username)
    let who: { login: string; scopes: string[] }
    try {
      who = await probe.whoami()
    } catch (err) {
      throw errors.badRequest('git_token_invalid', `Provider rejected the token: ${(err as Error).message}`)
    }
    const [row] = await db
      .insert(gitConnections)
      .values({
        workspaceId: req.workspaceId!,
        provider: body.provider,
        authType: body.authType,
        accountLogin: who.login,
        scopes: who.scopes,
        baseUrl: body.baseUrl,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('git connection insert failed')
    await vault.put(req.workspaceId!, 'pipeline', row.id, 'token', body.token)
    if (username) await vault.put(req.workspaceId!, 'pipeline', row.id, 'username', username)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'git_connection.create',
      resourceType: 'git_connection',
      resourceId: row.id,
      metadata: { provider: row.provider, accountLogin: row.accountLogin },
      ip: req.ip,
    })
    return reply.status(201).send(serialize(row))
  })

  app.delete('/git-connections/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadConnection(req.workspaceId!, id)
    const dependents = await db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(and(eq(projects.workspaceId, req.workspaceId!), eq(projects.gitConnectionId, id)))
    if (dependents.length > 0) {
      throw errors.conflict('connection_in_use', 'Projects still use this connection', { projects: dependents })
    }
    await vault.removeAll('pipeline', id)
    await db.delete(gitConnections).where(eq(gitConnections.id, id))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'git_connection.delete',
      resourceType: 'git_connection',
      resourceId: id,
      metadata: { provider: row.provider, accountLogin: row.accountLogin },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  /**
   * "Will a push reach us" for everything on one connection: is the token still
   * good, can a provider reach PUBLIC_URL, and does each project's repo carry
   * its hook. Reads only — installing is `POST /projects/:id/webhook`, one
   * project at a time, so a refusal names the repository it belongs to.
   */
  app.get('/git-connections/:id/webhooks', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const conn = await loadConnection(req.workspaceId!, id)
    const driver = await driverForConnection(conn)
    const publicUrl = publicUrlCheck(config.PUBLIC_URL, Boolean(conn.baseUrl))
    let token: { ok: boolean; login: string | null; scopes: string[]; canManageHooks: boolean | null; reason: string | null }
    try {
      const who = await driver.whoami()
      token = { ok: true, login: who.login, scopes: who.scopes, canManageHooks: canManageHooks(conn.provider, who.scopes), reason: null }
    } catch (err) {
      token = { ok: false, login: null, scopes: [], canManageHooks: null, reason: `The provider rejected the stored token: ${(err as Error).message}` }
    }
    const rows = await db
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, req.workspaceId!), eq(projects.gitConnectionId, id)))
      .orderBy(projects.name)
      .limit(WEBHOOK_CHECK_MAX_PROJECTS + 1)
    const checked = rows.slice(0, WEBHOOK_CHECK_MAX_PROJECTS)
    // a dead token would only produce the same refusal once per project
    const items = token.ok
      ? await Promise.all(
          checked.map(async (project) => ({
            projectId: project.id,
            name: project.name,
            repo: project.repo,
            ...(await readWebhookStatus(project, conn, driver)),
          })),
        )
      : []
    return { provider: conn.provider, publicUrl, token, projects: items, truncated: rows.length > checked.length }
  })

  // §12.2 repo browser for project creation
  app.get('/git-connections/:id/repos', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { search } = z.object({ search: z.string().max(200).optional() }).parse(req.query)
    const driver = await driverForConnection(await loadConnection(req.workspaceId!, id))
    return { items: await driver.listRepos(search) }
  })

  /**
   * Branches of a repo that is not a project yet. `/projects/:id/branches` needs a
   * project row; the PLAN_6 A1 wizard picks a branch *before* anything is created,
   * so it needs the same list keyed on the connection instead.
   */
  app.get('/git-connections/:id/branches', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { repo } = z
      .object({ repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'repo must be "org/name"') })
      .parse(req.query)
    const driver = await driverForConnection(await loadConnection(req.workspaceId!, id))
    return { items: await driver.listBranches(repo) }
  })
}
