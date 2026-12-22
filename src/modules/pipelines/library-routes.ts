import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import {
  checkVersionBody,
  createItem,
  createLibraryItemSchema,
  deleteItem,
  itemVersions,
  libraryUsage,
  libraryVersionBodySchema,
  lineDiff,
  upgradePins,
  listLibrary,
  loadItem,
  publishVersion,
  serializeItem,
  serializeVersion,
  versionFromSource,
  versionYaml,
} from './library.js'
import { LIBRARY_STARTERS, findStarter, serializeStarter } from './library-starters.js'
import { applyDuplicate, findDuplicates, previewExtract, workspacePipelines } from './library-suggest.js'
import { normalizePipelineDef, isLibraryRef } from './schemas.js'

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

  // the starter library — ready-made items a workspace adds to its OWN library
  app.get('/pipeline-library/starters', { preHandler: read }, async (req) => {
    const names = new Set((await listLibrary(req.workspaceId!)).map((i) => i.name))
    return { data: LIBRARY_STARTERS.map((s) => serializeStarter(s, names)) }
  })

  app.post('/pipeline-library/starters/:starterId/add', { preHandler: write }, async (req, reply) => {
    const { starterId } = req.params as { starterId: string }
    const starter = findStarter(starterId)
    const q = z.object({ name: z.string().optional() }).parse(req.body ?? {})
    const body = createLibraryItemSchema.parse({
      name: q.name ?? starter.name,
      kind: starter.kind,
      description: starter.summary,
      changelog: `Added from the starter library (${starter.id})`,
      ...versionFromSource(starter.source),
    })
    const { item, version } = await createItem(req.workspaceId!, req.auth!.userId, body)
    await audit(req, 'pipeline_library.create', item.id, { name: item.name, kind: item.kind, version: 1, starter: starter.id })
    // the list shape, so a picker can use the new item straight away
    return reply.status(201).send({ ...serializeItem(item), latestVersion: version.version, inputs: version.inputs })
  })

  // steps repeated across this workspace's pipelines — "make one library item?"
  app.get('/pipeline-library/duplicates', { preHandler: read }, async (req) => {
    const { rows, unscanned } = await workspacePipelines(req.workspaceId!)
    return { data: findDuplicates(rows).map(({ key: _k, ...d }) => d), unscanned }
  })

  app.post('/pipeline-library/duplicates/:id/apply', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = z
      .object({ name: z.string(), description: z.string().max(1000).optional(), replace: z.array(z.string().uuid()).max(100).default([]) })
      .parse(req.body ?? {})
    const out = await applyDuplicate(req.workspaceId!, req.auth!.userId, id, body)
    await audit(req, 'pipeline_library.create', out.item.id, {
      name: out.item.name,
      kind: 'step',
      version: 1,
      fromDuplicate: id,
      replacedIn: out.results.filter((r) => r.status === 'updated').map((r) => r.projectId),
    })
    return reply.status(201).send({
      item: { ...serializeItem(out.item), latestVersion: out.version.version, inputs: out.version.inputs },
      results: out.results,
    })
  })

  // "Save as library item" from the canvas: what the selected steps would look like as one
  app.post('/pipeline-library/extract', { preHandler: read }, async (req) => {
    const body = z.object({ steps: z.array(z.record(z.unknown())).min(1).max(20), projectId: z.string().uuid().optional() }).parse(req.body ?? {})
    if (body.steps.some((s) => isLibraryRef(s.uses))) {
      throw errors.badRequest('library_nested', 'A step that already comes from the library cannot go into another library item')
    }
    const steps = normalizePipelineDef({ jobs: [{ id: 'probe', steps: body.steps }] }).jobs[0]!.steps
    const { rows } = await workspacePipelines(req.workspaceId!)
    const preview = previewExtract(steps, rows, body.projectId)
    if (!preview) throw errors.badRequest('cannot_generalize', 'These steps differ from each other in too many places to make one item')
    // the same check publishing runs, so the dialog never offers something Save would refuse
    let problem: string | null = null
    try {
      checkVersionBody('step', libraryVersionBodySchema.parse({ inputs: preview.inputs, definition: { steps: preview.steps } }))
    } catch (err) {
      problem = err instanceof Error ? err.message : 'invalid'
    }
    return { ...preview, problem }
  })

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

  // move pins: "2 pipelines are on @1, latest is @3 — upgrade"
  app.post('/pipeline-library/:id/upgrade', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = z.object({ to: z.number().int().min(1).optional(), projectIds: z.array(z.string().uuid()).min(1).max(100) }).parse(req.body ?? {})
    const item = await loadItem(req.workspaceId!, id)
    const to = body.to ?? (await itemVersions(item.id))[0]?.version ?? 1
    const results = await upgradePins(item, to, body.projectIds)
    await audit(req, 'pipeline_library.upgrade', item.id, {
      name: item.name,
      to,
      projects: results.filter((r) => r.status === 'updated').map((r) => r.projectId),
    })
    return { to, results }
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
