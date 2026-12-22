import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { secrets } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { vault, type SecretOwnerType } from '../../lib/vault.js'

export async function secretRoutes(app: FastifyInstance): Promise<void> {
  // reveal is credential-class (§3.3, §22.2): Admin+, session-only (no token
  // scope exists for it — same posture as api-token management), audit-logged.
  const guard = [
    app.requireRole('admin'),
    async (req: Parameters<typeof app.requireAuth>[0]) => {
      if (req.auth?.kind !== 'session') throw errors.forbidden('Secrets must be revealed with a session')
    },
  ]

  app.post('/secrets/:id/reveal', { preHandler: guard }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select({ id: secrets.id, ownerType: secrets.ownerType, ownerId: secrets.ownerId, key: secrets.key })
      .from(secrets)
      .where(and(eq(secrets.id, id), eq(secrets.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('secret', id)

    const value = await vault.get(row.ownerType as SecretOwnerType, row.ownerId, row.key)
    if (value === null) throw errors.notFound('secret', id)

    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'secret.reveal',
      resourceType: row.ownerType,
      resourceId: row.ownerId,
      metadata: { secretId: row.id, key: row.key },
      ip: req.ip,
    })
    return { id: row.id, ownerType: row.ownerType, ownerId: row.ownerId, key: row.key, value }
  })
}
