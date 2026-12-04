import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { assertObjectAccess } from '../teams/gate.js'
import { assertAppWritable, assertEnvironmentConfirmed } from './environments.js'
import { resolveEnvironment } from './provision.js'
import {
  storageDeleteDataSchema,
  storageDeleteSchema,
  storagePutSchema,
  storageQuerySchema,
} from './schemas.js'
import { loadApplication, serializeEnvironment } from './service.js'
import { deleteVolumeData, detachVolume, listVolumes, saveVolume, serializeVolume, storageView } from './storage.js'
import { VOLUME_NAME_RE, normalizeMountPath } from './storage-rules.js'

/**
 * docs/APP_STORAGE.md S1 — persistent disks per environment.
 *
 * Saving and detaching change the INTENT only and say so (`applies:
 * 'next_deploy'`): the disk is created, grown, mounted and unmounted by the
 * deploy driver, the one path that writes the workload. Deleting a detached
 * disk's data is the single call here that writes to the cluster, and it is
 * admin-only, name-confirmed and audited.
 */
export async function storageRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:deployments')]

  const audit = (req: FastifyRequest, action: string, id: string, metadata: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'application',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  const volumeName = (raw: string): string => {
    if (!VOLUME_NAME_RE.test(raw)) {
      throw errors.badRequest(
        'invalid_volume_name',
        'A disk name is 1–20 lowercase letters, digits or dashes, starting with a letter',
      )
    }
    return raw
  }

  app.get('/applications/:id/storage', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = storageQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    await assertObjectAccess(req, 'environment', environment.id, 'view')
    return { environment: serializeEnvironment(environment), ...(await storageView(row, environment)) }
  })

  app.put('/applications/:id/storage/:name', { preHandler: write }, async (req) => {
    const params = req.params as { id: string; name: string }
    const name = volumeName(params.name)
    const body = storagePutSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, params.id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    await assertObjectAccess(req, 'environment', environment.id, 'operate')
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)

    const before = (await listVolumes(row, environment.id)).find((v) => v.name === name) ?? null
    const result = await saveVolume(row, environment, name, {
      mountPath: normalizeMountPath(body.mountPath),
      sizeGb: body.sizeGb,
      storageClass: body.storageClass,
      accessMode: body.accessMode,
      fsGroup: body.fsGroup,
    })
    await audit(req, result.created ? 'app_volume.create' : 'app_volume.update', row.id, {
      environment: environment.slot,
      environmentId: environment.id,
      volume: name,
      previousSizeGb: before?.sizeGb ?? null,
      mountPath: result.volume.mountPath,
      sizeGb: result.volume.sizeGb,
      accessMode: result.volume.accessMode,
    })
    return {
      volume: serializeVolume(result.volume),
      created: result.created,
      warnings: result.warnings,
      applies: 'next_deploy' as const,
    }
  })

  /** Detach — the data stays in the cluster until "Delete data". */
  app.delete('/applications/:id/storage/:name', { preHandler: write }, async (req) => {
    const params = req.params as { id: string; name: string }
    const name = volumeName(params.name)
    // a DELETE carries no body from most clients — the fields ride on the query
    const body = storageDeleteSchema.parse(req.body ?? req.query ?? {})
    const row = await loadApplication(req.workspaceId!, params.id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    await assertObjectAccess(req, 'environment', environment.id, 'operate')
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)
    const removed = await detachVolume(row, environment, name)
    await audit(req, 'app_volume.detach', row.id, {
      environment: environment.slot,
      environmentId: environment.id,
      volume: name,
    })
    return { detached: serializeVolume(removed), applies: 'next_deploy' as const, dataKept: true }
  })

  // POST, not DELETE: it carries a typed confirmation, and a DELETE body is not
  // something every client (ours included) sends
  app.post('/applications/:id/storage/:name/delete-data', { preHandler: admin }, async (req) => {
    const params = req.params as { id: string; name: string }
    const name = volumeName(params.name)
    const body = storageDeleteDataSchema.parse(req.body ?? {})
    if (body.confirmName.trim() !== name) {
      throw errors.badRequest('confirmation_required', `Type "${name}" to delete this disk's data.`, { volume: name })
    }
    const row = await loadApplication(req.workspaceId!, params.id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    await assertObjectAccess(req, 'environment', environment.id, 'manage')
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)
    const result = await deleteVolumeData(row, environment, name)
    await audit(req, 'app_volume.delete_data', row.id, {
      environment: environment.slot,
      environmentId: environment.id,
      volume: name,
      claim: result.claimName,
    })
    return { deleted: true, claimName: result.claimName }
  })
}
