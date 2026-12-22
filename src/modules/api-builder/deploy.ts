import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { deployedEndpoints } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import { loadSource } from '../data-sources/service.js'
import { VAULT_AUTH_KEY } from './endpoint-auth.js'
import type { DeployEndpointInput, EndpointAuth, EndpointAuthInput, EndpointSource } from './schemas.js'
import { normalizePath, validateSource, type DeployedEndpointRow } from './service.js'

/**
 * §15.2 — putting an endpoint live. One path for the POST route and the
 * assistant's `deploySqlEndpoint`, so an endpoint proposed from a conversation
 * passes exactly the checks one built in the editor does.
 */

export const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

export const pathConflict = () =>
  errors.conflict('path_taken', 'An endpoint with this method and path already exists in the workspace')

/**
 * jwt secret material never lands in the row: it moves to the vault and the
 * stored auth carries only `secretRef` (§15.2). Returns the storable auth and
 * the secret to vault (if any).
 */
export function prepareAuth(input: EndpointAuthInput, existing?: EndpointAuth): { auth: EndpointAuth; secret: string | null } {
  if (input.mode === 'jwt') {
    const { secret, ...rest } = input
    if (input.algorithm === 'HS256' && !secret && !(existing?.mode === 'jwt' && existing.secretRef)) {
      throw errors.badRequest('missing_secret', 'HS256 requires a shared secret')
    }
    if (input.algorithm !== 'HS256' && !secret && !input.jwksUrl && !(existing?.mode === 'jwt' && existing.secretRef)) {
      throw errors.badRequest('missing_secret', `${input.algorithm} requires a PEM public key (secret) or a jwksUrl`)
    }
    const keepRef = !secret && existing?.mode === 'jwt' ? existing.secretRef : undefined
    return {
      auth: { ...rest, secretRef: secret ? VAULT_AUTH_KEY : keepRef },
      secret: secret ?? null,
    }
  }
  return { auth: { ...input }, secret: null }
}

/** Validate the SQL source: bound `:param` placeholders only, existing pg/mysql datasource. */
export async function checkSource(workspaceId: string, source: EndpointSource, path: string): Promise<void> {
  validateSource(source, path)
  const row = await loadSource(workspaceId, source.datasourceId)
  if (!sqlDialectOf(row.type)) {
    throw errors.badRequest('wrong_source_type', `Deployed endpoints require a ${SQL_SOURCE_TYPES.join(', ')} source`)
  }
}

export async function deployEndpoint(
  actor: { workspaceId: string; userId: string },
  body: DeployEndpointInput,
): Promise<DeployedEndpointRow> {
  const path = normalizePath(body.path)
  await checkSource(actor.workspaceId, body.source, path)
  const { auth, secret } = prepareAuth(body.auth)

  let row: DeployedEndpointRow | undefined
  try {
    ;[row] = await db
      .insert(deployedEndpoints)
      .values({
        workspaceId: actor.workspaceId,
        requestRef: body.requestId ? { requestId: body.requestId } : null,
        path,
        method: body.method,
        source: body.source,
        auth,
        cache: body.cache,
        cors: body.cors,
        environment: body.environment,
        status: 'deploying',
        rateLimitRps: body.rateLimitRps,
        createdBy: actor.userId,
      })
      .returning()
  } catch (err) {
    if (isUniqueViolation(err)) throw pathConflict()
    throw err
  }
  if (!row) throw errors.internal('endpoint insert failed')
  if (secret) await vault.put(actor.workspaceId, 'endpoint', row.id, VAULT_AUTH_KEY, secret)

  // config validated + secrets stored → live (not-deployed → deploying → deployed)
  const [deployed] = await db
    .update(deployedEndpoints)
    .set({ status: 'deployed' })
    .where(eq(deployedEndpoints.id, row.id))
    .returning()
  return deployed!
}
