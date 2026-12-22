import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { count, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config, webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { gitConnections } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import {
  buildGithubAppManifest,
  convertGithubAppManifest,
  getInstallation,
  githubAppManifestAction,
  githubAppSelfSetup,
  githubAppWebhookUrl,
  installerCanSee,
  loadGithubApp,
  removeGithubApp,
  requireGithubApp,
  saveGithubApp,
} from './github-app.js'
import { publicUrlCheck } from './webhook-setup.js'

/**
 * GitHub App connect flow — docs/CONNECT_APPS.md §3.
 *
 *  - `GET    /git/github-app`                  is an App registered on this deployment?
 *  - `POST   /git/github-app/manifest`         owner: build the manifest form (self-hosted)
 *  - `GET    /git/github-app/manifest/callback` GitHub → us: convert the code, store the App
 *  - `DELETE /git/github-app`                  owner: forget a vault-stored App
 *  - `POST   /git/github-app/install`          editor: where to send the browser to install
 *  - `GET    /git/github-app/setup`            GitHub → us after install: verify + connect
 *
 * The two GET callbacks are browser navigations from github.com, so they carry the
 * session cookie but no X-Workspace-Id: the workspace and the user come from the
 * `state` we wrote, and the user must be the one holding the session now. They end
 * in a redirect to the web app, never a JSON body somebody would be stranded on.
 */

const MANIFEST_STATE_TTL = 3600 // GitHub's manifest code itself lives one hour
const INSTALL_STATE_TTL = 600
const manifestKey = (s: string) => `ghapp:manifest:${s}`
const installKey = (s: string) => `ghapp:install:${s}`

interface PendingState {
  userId: string
  workspaceId: string
  returnTo?: string
}

const manifestBodySchema = z
  .object({
    // a GitHub organization login; absent = the owner's personal account
    org: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, 'Not a GitHub organization name')
      .optional(),
    public: z.boolean().default(false),
  })
  .strict()

const installBodySchema = z
  .object({
    // a path inside the web app — never an origin, so the redirect cannot leave it
    returnTo: z
      .string()
      .max(300)
      .regex(/^\/(?!\/)[^\s\\]*$/, 'returnTo must be a path')
      .optional(),
  })
  .strict()

const callbackQuerySchema = z.object({
  code: z.string().max(200).optional(),
  state: z.string().max(100).optional(),
  installation_id: z.coerce.number().int().positive().optional(),
  setup_action: z.string().max(40).optional(),
})

const settingsUrl = (params: Record<string, string>) =>
  `${webUrl()}/settings?${new URLSearchParams({ tab: 'integrations', ...params }).toString()}`

function withParams(path: string, params: Record<string, string>): string {
  const sep = path.includes('?') ? '&' : '?'
  return `${webUrl()}${path}${sep}${new URLSearchParams(params).toString()}`
}

async function takeState(app: FastifyInstance, key: string): Promise<PendingState | null> {
  const raw = await app.redis.getdel(key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PendingState
  } catch {
    return null
  }
}

/** The callbacks only honour the person who started the flow, in this browser. */
function sessionUser(req: FastifyRequest): string | null {
  return req.auth?.kind === 'session' ? req.auth.userId : null
}

function errorCode(err: unknown): string {
  return err instanceof AppError ? err.code : 'github_unreachable'
}

export async function githubAppRoutes(app: FastifyInstance): Promise<void> {
  const readGate = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const connectGate = [app.requireRole('editor'), app.requireScope('write:pipelines')]
  const ownerGate = [app.requireRole('owner')]

  app.get('/git/github-app', { preHandler: readGate }, async () => {
    const reg = await loadGithubApp()
    const publicUrl = publicUrlCheck(config.PUBLIC_URL, false)
    return {
      configured: Boolean(reg),
      source: reg?.source ?? null,
      slug: reg?.slug ?? null,
      name: reg?.name ?? null,
      htmlUrl: reg?.htmlUrl ?? null,
      owner: reg?.owner ?? null,
      // can the owner register one from here (self-hosted, nothing in env)?
      selfSetup: githubAppSelfSetup(),
      // without the App's OAuth client the installer cannot be verified, so connect refuses
      canVerifyInstaller: Boolean(reg?.clientId && reg?.clientSecret),
      webhookUrl: githubAppWebhookUrl(),
      publicUrl,
    }
  })

  app.post('/git/github-app/manifest', { preHandler: ownerGate }, async (req) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Registering the GitHub App needs a signed-in owner, not a token')
    if (!githubAppSelfSetup()) {
      throw errors.badRequest('github_app_self_setup_off', 'This deployment does not register its own GitHub App')
    }
    if (await loadGithubApp(true)) {
      throw errors.conflict('github_app_exists', 'A GitHub App is already registered for this deployment')
    }
    const body = manifestBodySchema.parse(req.body ?? {})
    const state = randomBytes(24).toString('base64url')
    const pending: PendingState = { userId: req.auth.userId, workspaceId: req.workspaceId! }
    await app.redis.set(manifestKey(state), JSON.stringify(pending), 'EX', MANIFEST_STATE_TTL)
    const manifest = buildGithubAppManifest({ publicUrl: config.PUBLIC_URL, webUrl: webUrl(), public: body.public })
    return {
      action: githubAppManifestAction(body.org ?? null, state),
      manifest: JSON.stringify(manifest),
      publicUrl: publicUrlCheck(config.PUBLIC_URL, false),
    }
  })

  app.get('/git/github-app/manifest/callback', async (req, reply) => {
    const q = callbackQuerySchema.parse(req.query)
    const fail = (code: string) => reply.redirect(settingsUrl({ github_app_error: code }))
    if (!q.state || !q.code) return fail('github_app_missing_code')
    const pending = await takeState(app, manifestKey(q.state))
    if (!pending) return fail('github_app_state_expired')
    const userId = sessionUser(req)
    if (!userId || userId !== pending.userId) return fail('github_app_wrong_user')
    try {
      await requireMemberRole(pending.workspaceId, userId, 'owner')
      if (!githubAppSelfSetup()) return fail('github_app_self_setup_off')
      if (await loadGithubApp(true)) return fail('github_app_exists')
      const reg = await convertGithubAppManifest(q.code)
      await saveGithubApp(reg)
      await writeAudit({
        workspaceId: pending.workspaceId,
        actorId: userId,
        action: 'github_app.register',
        resourceType: 'github_app',
        resourceId: String(reg.appId),
        metadata: { slug: reg.slug, owner: reg.owner },
        ip: req.ip,
      })
      return reply.redirect(settingsUrl({ github_app: 'created' }))
    } catch (err) {
      req.log.warn({ err }, 'github app manifest conversion failed')
      return fail(errorCode(err))
    }
  })

  app.delete('/git/github-app', { preHandler: ownerGate }, async (req, reply) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Removing the GitHub App needs a signed-in owner, not a token')
    const reg = await loadGithubApp(true)
    if (!reg) throw errors.notFound('github_app')
    if (reg.source !== 'vault') {
      throw errors.badRequest('github_app_from_env', 'This App comes from the server environment; remove it there')
    }
    const [inUse] = await db.select({ n: count() }).from(gitConnections).where(eq(gitConnections.authType, 'app'))
    const n = inUse?.n ?? 0
    if (n > 0) {
      throw errors.conflict('github_app_in_use', `${n} git connection(s) still use this App; remove them first`, { connections: n })
    }
    await removeGithubApp()
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth.userId,
      action: 'github_app.remove',
      resourceType: 'github_app',
      resourceId: String(reg.appId),
      metadata: { slug: reg.slug },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  app.post('/git/github-app/install', { preHandler: connectGate }, async (req) => {
    if (req.auth?.kind !== 'session') {
      throw errors.forbidden('Installing the GitHub App is done in a browser by a signed-in member')
    }
    const reg = await requireGithubApp()
    if (!reg.clientId || !reg.clientSecret) {
      throw errors.badRequest(
        'github_app_cannot_verify',
        'The GitHub App has no OAuth client id/secret configured, so the installer cannot be verified',
      )
    }
    const body = installBodySchema.parse(req.body ?? {})
    const state = randomBytes(24).toString('base64url')
    const pending: PendingState = { userId: req.auth.userId, workspaceId: req.workspaceId!, returnTo: body.returnTo }
    await app.redis.set(installKey(state), JSON.stringify(pending), 'EX', INSTALL_STATE_TTL)
    const url = new URL(`${config.GITHUB_WEB_BASE.replace(/\/+$/, '')}/apps/${encodeURIComponent(reg.slug)}/installations/new`)
    url.searchParams.set('state', state)
    return { url: url.toString() }
  })

  app.get('/git/github-app/setup', async (req, reply) => {
    const q = callbackQuerySchema.parse(req.query)
    // an existing installation's settings changed on GitHub (setup_on_update) — no state, nothing to store
    if (!q.state) {
      return reply.redirect(settingsUrl(q.setup_action === 'update' ? { github_app: 'updated' } : { github_app_error: 'github_app_state_expired' }))
    }
    const pending = await takeState(app, installKey(q.state))
    if (!pending) return reply.redirect(settingsUrl({ github_app_error: 'github_app_state_expired' }))
    const back = pending.returnTo ?? '/settings?tab=integrations'
    const fail = (code: string) => reply.redirect(withParams(back, { github_app_error: code }))

    const userId = sessionUser(req)
    if (!userId || userId !== pending.userId) return fail('github_app_wrong_user')
    // an organization member asked an org owner to approve — nothing installed yet
    if (q.setup_action === 'request') return reply.redirect(withParams(back, { github_app: 'requested' }))
    if (!q.installation_id) return fail('github_app_missing_installation')
    if (!q.code) return fail('github_app_missing_code')

    try {
      await requireMemberRole(pending.workspaceId, userId, 'editor')
      const reg = await requireGithubApp()
      // the installation_id in the URL is a claim; the OAuth code proves the person
      // completing this flow can see that installation on GitHub
      if (!(await installerCanSee(reg, q.code, q.installation_id))) return fail('github_app_not_installer')
      const inst = await getInstallation(reg, q.installation_id)
      if (inst.suspended) return fail('github_app_suspended')

      const [existing] = await db
        .select({ id: gitConnections.id, workspaceId: gitConnections.workspaceId })
        .from(gitConnections)
        .where(eq(gitConnections.installationId, inst.id))
        .limit(1)
      if (existing) {
        if (existing.workspaceId !== pending.workspaceId) return fail('github_app_installation_taken')
        return reply.redirect(withParams(back, { github_app: 'connected', connection: existing.id }))
      }

      const [row] = await db
        .insert(gitConnections)
        .values({
          workspaceId: pending.workspaceId,
          provider: 'github',
          authType: 'app',
          accountLogin: inst.account,
          scopes: Object.entries(inst.permissions).map(([k, v]) => `${k}:${v}`),
          installationId: inst.id,
          createdBy: userId,
        })
        .returning({ id: gitConnections.id })
      await writeAudit({
        workspaceId: pending.workspaceId,
        actorId: userId,
        action: 'git_connection.create',
        resourceType: 'git_connection',
        resourceId: row!.id,
        metadata: { provider: 'github', authType: 'app', account: inst.account, installationId: inst.id },
        ip: req.ip,
      })
      return reply.redirect(withParams(back, { github_app: 'connected', connection: row!.id }))
    } catch (err) {
      // unique index: another workspace connected the same installation a moment ago
      if ((err as { code?: string }).code === '23505') return fail('github_app_installation_taken')
      req.log.warn({ err }, 'github app setup failed')
      return fail(errorCode(err))
    }
  })
}

