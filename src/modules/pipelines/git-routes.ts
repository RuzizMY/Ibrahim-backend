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

/** Git connections (§12.1–12.2, plan 09 task 1). Token write-only → vault. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serialize = (row: GitConnectionRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  provider: row.provider,
  authType: row.authType,
  accountLogin: row.accountLogin,
  scopes: row.scopes,
  baseUrl: row.baseUrl,
  token: { set: true }, // §3.3 mask — plaintext never leaves the vault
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
    const probe = getGitDriver(body.provider, body.token, body.baseUrl)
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
