import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import {
  createItem,
  createLibraryItemSchema,
  deleteItem,
  itemVersions,
  libraryUsage,
  libraryVersionBodySchema,
  lineDiff,
  listLibrary,
  loadItem,
  publishVersion,
  serializeItem,
  serializeVersion,
  versionFromSource,
  versionYaml,
} from './library.js'

/**
 * docs/CI_GAPS.md G8 — the workspace step library. Reads are any member's;
 * publishing is an editor's, because a published version runs inside every
 * pipeline that pins it. Versions are immutable — there is no PATCH.
 */
/** The editor sends YAML as `source`; an API caller may send `inputs` + `definition` instead. */
function withSource(body: unknown): Record<string, unknown> {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.source !== 'string') return b
  const { source, ...rest } = b
  return { ...rest, ...versionFromSource(source as string) }
}

export async function libraryRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]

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
      resourceType: 'pipeline_library_item',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/pipeline-library', { preHandler: read }, async (req) => ({ data: await listLibrary(req.workspaceId!) }))

  app.post('/pipeline-library', { preHandler: write }, async (req, reply) => {
    const body = createLibraryItemSchema.parse(withSource(req.body))
    const { item, version } = await createItem(req.workspaceId!, req.auth!.userId, body)
    await audit(req, 'pipeline_library.create', item.id, { name: item.name, kind: item.kind, version: 1 })
    return reply.status(201).send({ ...serializeItem(item), versions: [serializeVersion(version)] })
  })

  app.get('/pipeline-library/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const item = await loadItem(req.workspaceId!, id)
    // `source` is what the editor opens: the version as YAML
    return { ...serializeItem(item), versions: (await itemVersions(item.id)).map((v) => ({ ...serializeVersion(v), source: versionYaml(v) })) }
  })

  app.post('/pipeline-library/:id/versions', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = libraryVersionBodySchema.extend({ description: z.string().max(1000).optional() }).parse(withSource(req.body))
    const item = await loadItem(req.workspaceId!, id)
    const version = await publishVersion(item, req.auth!.userId, body)
    await audit(req, 'pipeline_library.publish', item.id, { name: item.name, version: version.version })
    return reply.status(201).send(serializeVersion(version))
  })

  app.get('/pipeline-library/:id/usage', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const item = await loadItem(req.workspaceId!, id)
    const latest = (await itemVersions(item.id))[0]?.version ?? 0
    const { usage, unscanned } = await libraryUsage(req.workspaceId!, item.name)
    return { latestVersion: latest, data: usage.map((u) => ({ ...u, behind: latest - u.version })), unscanned }
  })

  app.get('/pipeline-library/:id/diff', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) }).parse(req.query)
    const item = await loadItem(req.workspaceId!, id)
    const versions = await itemVersions(item.id)
    const from = versions.find((v) => v.version === q.from)
    const to = versions.find((v) => v.version === q.to)
    if (!from || !to) throw errors.notFound('Library version')
    const a = versionYaml(from)
    const b = versionYaml(to)
    return { from: q.from, to: q.to, fromYaml: a, toYaml: b, lines: lineDiff(a, b) }
  })

  app.delete('/pipeline-library/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const item = await loadItem(req.workspaceId!, id)
    await deleteItem(item)
    await audit(req, 'pipeline_library.delete', item.id, { name: item.name })
    return reply.status(204).send()
  })
}
