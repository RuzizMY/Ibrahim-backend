import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { apiTokens } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { idParams } from '../../lib/route-schemas.js'
import { writeAudit } from '../../lib/audit.js'
import { hashToken, newApiToken } from '../../plugins/auth.js'
import { publishTokenRevocation } from '../telemetry/token-cache.js'

/** §4.3 token scope list — tokens carry a subset; `read:*` covers all read scopes. */
export const TOKEN_SCOPES = [
  'read:*',
  'write:workflows',
  'run:workflows',
  'write:connectors',
  'read:alerts',
  'write:alerts',
  'run:pipelines',
  'deploy:*',
  'predict:models',
  'invoke:apis',
  'write:state-machines',
  'write:infra',
  // plan 18 — read:pages is already covered by read:*
  'write:pages',
  // PLAN_7 T0 — telemetry ingest for applications that ship OTLP with no agent on
  // the host. Write-only by design: it grants no read over anything already stored.
  'ingest:telemetry',
  // PLAN_9 N1 — assistant sessions, messages and (from N6) approval decisions.
  // Reads ride read:*. There is deliberately no per-tool scope: a tool's authority
  // comes from the endpoint it calls, not from holding an assistant scope.
  'write:assistant',
  // PLAN_10 Phase 1 — support cases/customers/tasks/SLA. Reads ride read:*.
  'write:support',
  // PLAN_10 Phase 2 — browser SDK problem reports. Write-only by design: the token
  // lives in customer-site JavaScript and grants no read over anything stored.
  'ingest:support',
  // docs/TEAMS.md TM4 — an identity provider provisioning users and syncing groups into teams
  // over SCIM 2.0. Only valid on a token whose owner is a workspace admin, re-checked per call.
  'write:scim',
  // docs/ANALYTICS.md R4 — watch session replays. Deliberately NOT a read scope, so `read:*`
  // does not grant it: watching a person use a page is more sensitive than any chart (§7.6).
  'view:replay',
] as const

const createSchema = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.enum(TOKEN_SCOPES)).min(1),
  expiresAt: z.string().datetime().optional(),
})

// the secret itself is never editable — a leaked token is revoked, not renamed
const updateSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    scopes: z.array(z.enum(TOKEN_SCOPES)).min(1).optional(),
  })
  .refine((body) => body.name !== undefined || body.scopes !== undefined, {
    message: 'Provide name or scopes',
  })

const tokenMeta = {
  id: apiTokens.id,
  name: apiTokens.name,
  scopes: apiTokens.scopes,
  lastUsedAt: apiTokens.lastUsedAt,
  expiresAt: apiTokens.expiresAt,
  revokedAt: apiTokens.revokedAt,
  createdAt: apiTokens.createdAt,
}

const tags = ['api-tokens']

export async function apiTokenRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  // token management is credential-class (§4.2): admin+, session auth only —
  // a token cannot mint or revoke tokens (no such scope exists in §4.3).
  // preValidation, not preHandler: the guards answer before the route schema does.
  const guard = [
    app.requireRole('admin'),
    async (req: Parameters<typeof app.requireAuth>[0]) => {
      if (req.auth?.kind !== 'session') throw errors.forbidden('API tokens must be managed with a session')
    },
  ]

  app.get('/api-tokens', { preValidation: guard, schema: { tags } }, async (req) => {
    const items = await db
      .select(tokenMeta)
      .from(apiTokens)
      .where(and(eq(apiTokens.workspaceId, req.workspaceId!), isNull(apiTokens.revokedAt)))
    return { items }
  })

  app.post('/api-tokens', { preValidation: guard, schema: { tags, body: createSchema } }, async (req, reply) => {
    const body = req.body
    const token = newApiToken()
    const [row] = await db
      .insert(apiTokens)
      .values({
        workspaceId: req.workspaceId!,
        userId: req.auth!.userId,
        name: body.name,
        tokenHash: hashToken(token), // sha256 at rest; plaintext never stored
        scopes: body.scopes,
        expiresAt: body.expiresAt ?? null,
      })
      .returning(tokenMeta)
    if (!row) throw errors.internal('token insert failed')
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'token.create',
      resourceType: 'api_token',
      resourceId: row.id,
      metadata: { name: body.name, scopes: body.scopes },
      ip: req.ip,
    })
    // plaintext shown exactly once (§4.1)
    return reply.status(201).send({ ...row, token })
  })

  const patchSchema = { tags, params: idParams, body: updateSchema }
  app.patch('/api-tokens/:id', { preValidation: guard, schema: patchSchema }, async (req) => {
    const { id } = req.params
    const body = req.body
    const active = and(
      eq(apiTokens.id, id),
      eq(apiTokens.workspaceId, req.workspaceId!),
      isNull(apiTokens.revokedAt),
    )
    const [before] = await db
      .select({ name: apiTokens.name, scopes: apiTokens.scopes, tokenHash: apiTokens.tokenHash })
      .from(apiTokens)
      .where(active)
    if (!before) throw errors.notFound('api token', id)
    // scopes are read from this row on every request, so the change applies to the
    // token's next call; the plaintext stays the same. Ingest caches the token's
    // tenant + scope (P1), so a scope change is pushed to every ingest process.
    const [row] = await db
      .update(apiTokens)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.scopes !== undefined ? { scopes: [...new Set(body.scopes)] } : {}),
      })
      .where(active)
      .returning(tokenMeta)
    if (!row) throw errors.notFound('api token', id)
    if (body.scopes !== undefined) await publishTokenRevocation({ hash: before.tokenHash })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'token.update',
      resourceType: 'api_token',
      resourceId: row.id,
      metadata: { name: row.name, previousName: before.name, scopes: row.scopes, previousScopes: before.scopes },
      ip: req.ip,
    })
    return row
  })

  app.delete('/api-tokens/:id', { preValidation: guard, schema: { tags, params: idParams } }, async (req, reply) => {
    const { id } = req.params
    const [row] = await db
      .update(apiTokens)
      .set({ revokedAt: new Date().toISOString() })
      .where(
        and(eq(apiTokens.id, id), eq(apiTokens.workspaceId, req.workspaceId!), isNull(apiTokens.revokedAt)),
      )
      .returning({ id: apiTokens.id, name: apiTokens.name, tokenHash: apiTokens.tokenHash })
    if (!row) throw errors.notFound('api token', id)
    // P1: ingest caches token → tenant; tell every process this one is gone
    await publishTokenRevocation({ hash: row.tokenHash })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'token.revoke',
      resourceType: 'api_token',
      resourceId: row.id,
      metadata: { name: row.name },
      ip: req.ip,
    })
    return reply.status(204).send()
  })
}
