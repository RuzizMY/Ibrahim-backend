import type { FastifyInstance, FastifyRequest } from 'fastify'
import { desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { users } from '../../db/schema/auth.js'
import { buildHosts, type BuildHostRow } from '../../db/schema/platform-settings.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import {
  dbSettingsIgnored,
  describeSettings,
  publishPlatformChange,
  resetPlatformSetting,
  setPlatformSetting,
  settingHistory,
  settingsLoadError,
} from '../../lib/platform-settings/index.js'
import { SETTING_GROUPS } from '../../lib/platform-settings/registry.js'
import { vault } from '../../lib/vault.js'
import { getMemberRole } from '../../plugins/auth.js'
import { describeDockerHost, envBuildHost } from '../pipelines/build-host-context.js'
import { NIL_WORKSPACE, SSH_KEY, SSH_PASSPHRASE, checkHost, hostSecrets, runsInUse, toRuntimeHost } from '../pipelines/build-hosts.js'

/**
 * docs/PLATFORM_SETTINGS.md P0 + P1 — deployment-wide settings and the build-host
 * registry, edited from /settings → Platform.
 *
 * Every route is for a PLATFORM ADMIN: a signed-in session (never an API token —
 * these settings reach every workspace, and a token is automation's credential),
 * an owner of the workspace it is acting from, and — when PLATFORM_ADMIN_EMAILS is
 * set — one of those addresses. Changes are audited against that workspace.
 */

interface Admin {
  userId: string
  workspaceId: string
}

const adminEmails = (): string[] =>
  config.PLATFORM_ADMIN_EMAILS.split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)

async function adminCheck(req: FastifyRequest): Promise<{ admin: Admin | null; reason: string | null }> {
  if (!req.auth) return { admin: null, reason: 'Sign in to manage platform settings.' }
  if (req.auth.kind !== 'session') return { admin: null, reason: 'Platform settings take a signed-in person, not an API token.' }
  if (!req.workspaceId) return { admin: null, reason: 'No workspace selected.' }
  const role = await getMemberRole(req.workspaceId, req.auth.userId)
  if (role !== 'owner') return { admin: null, reason: 'Only a workspace owner can manage platform settings.' }
  const allow = adminEmails()
  if (allow.length > 0) {
    const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, req.auth.userId)).limit(1)
    if (!u || !allow.includes(u.email.toLowerCase())) {
      return { admin: null, reason: 'This deployment limits platform settings to the people named in PLATFORM_ADMIN_EMAILS.' }
    }
  }
  return { admin: { userId: req.auth.userId, workspaceId: req.workspaceId }, reason: null }
}

async function requireAdmin(req: FastifyRequest): Promise<Admin> {
  const { admin, reason } = await adminCheck(req)
  if (!admin) throw errors.forbidden(reason ?? 'Platform admin only')
  return admin
}

// ---- build host validation -------------------------------------------------------------------

const DOCKER_HOST_RE = /^(ssh:\/\/([A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(:\d{1,5})?|tcp:\/\/[A-Za-z0-9.-]+(:\d{1,5})?|unix:\/\/\/[A-Za-z0-9._/-]+)$/
const BUILDKIT_ADDR_RE = /^tcp:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/
const NETWORK_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

const sshKeySchema = z
  .string()
  .max(16_384)
  .refine((k) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(k), 'a PEM / OpenSSH private key (-----BEGIN … PRIVATE KEY-----)')

const hostFields = {
  name: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'letters, digits, spaces, dots, dashes'),
  dockerHost: z.string().trim().regex(DOCKER_HOST_RE, 'ssh://user@host[:port], tcp://host:port or unix:///path'),
  enabled: z.boolean(),
  draining: z.boolean(),
  maxRuns: z.number().int().min(1).max(50),
  buildSlots: z.number().int().min(0).max(10),
  buildkitAddr: z.union([z.literal(''), z.string().trim().regex(BUILDKIT_ADDR_RE, 'tcp://host:port')]),
  buildkitNetwork: z.union([z.literal(''), z.string().trim().regex(NETWORK_RE, 'a Docker network name')]),
  buildkitConcurrency: z.number().int().min(1).max(50).nullable(),
}

const createSchema = z
  .object({
    ...hostFields,
    sshPrivateKey: sshKeySchema.optional(),
    sshPassphrase: z.string().max(1024).optional(),
  })
  .partial({ enabled: true, draining: true, maxRuns: true, buildSlots: true, buildkitAddr: true, buildkitNetwork: true, buildkitConcurrency: true })

const patchSchema = z
  .object({
    ...hostFields,
    /** a string replaces the stored key; null removes it; absent keeps it */
    sshPrivateKey: sshKeySchema.nullable(),
    sshPassphrase: z.string().max(1024).nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to change')

const testSchema = createSchema.extend({ id: z.string().uuid().optional() })

const needsKey = (dockerHost: string) => dockerHost.startsWith('ssh://')

function serializeHost(row: BuildHostRow, sshKeySet: boolean, inUse: number) {
  return {
    id: row.id,
    name: row.name,
    dockerHost: row.dockerHost,
    machine: describeDockerHost(row.dockerHost),
    enabled: row.enabled,
    draining: row.draining,
    maxRuns: row.maxRuns,
    buildSlots: row.buildSlots,
    buildkitAddr: row.buildkitAddr,
    buildkitNetwork: row.buildkitNetwork,
    buildkitConcurrency: row.buildkitConcurrency,
    sshKeySet,
    runsInUse: inUse,
    lastCheck: row.lastCheck ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function loadHost(id: string): Promise<BuildHostRow> {
  const [row] = await db.select().from(buildHosts).where(eq(buildHosts.id, id)).limit(1)
  if (!row) throw errors.notFound('build host', id)
  return row
}

function nameTaken(err: unknown): boolean {
  return /build_hosts_name_idx|duplicate key/i.test((err as Error).message ?? '')
}

export async function platformSettingsRoutes(app: FastifyInstance): Promise<void> {
  // ---- access ----------------------------------------------------------------------------
  app.get('/platform/access', async (req) => {
    const { admin, reason } = await adminCheck(req)
    return { admin: admin !== null, reason, ignoreDb: dbSettingsIgnored() }
  })

  // ---- settings (P0) ---------------------------------------------------------------------
  app.get('/platform/settings', async (req) => {
    await requireAdmin(req)
    return { ignoreDb: dbSettingsIgnored(), loadError: settingsLoadError(), groups: SETTING_GROUPS, settings: describeSettings() }
  })

  app.put('/platform/settings/:key', async (req) => {
    const admin = await requireAdmin(req)
    const { key } = req.params as { key: string }
    const { value } = z.object({ value: z.string().max(4096) }).parse(req.body)
    const res = await setPlatformSetting(key, value, admin.userId)
    await writeAudit({
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      action: 'platform_setting.update',
      resourceType: 'platform_setting',
      resourceId: key,
      metadata: { from: res.previous, to: res.value },
      ip: req.ip,
    })
    return { setting: describeSettings().find((s) => s.key === key) }
  })

  app.delete('/platform/settings/:key', async (req) => {
    const admin = await requireAdmin(req)
    const { key } = req.params as { key: string }
    const res = await resetPlatformSetting(key, admin.userId)
    await writeAudit({
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      action: 'platform_setting.reset',
      resourceType: 'platform_setting',
      resourceId: key,
      metadata: { from: res.previous },
      ip: req.ip,
    })
    return { setting: describeSettings().find((s) => s.key === key) }
  })

  app.get('/platform/settings/:key/history', async (req) => {
    await requireAdmin(req)
    const { key } = req.params as { key: string }
    const rows = await settingHistory(key)
    const ids = [...new Set(rows.map((r) => r.changedBy).filter((v): v is string => !!v))]
    const people = ids.length ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, ids)) : []
    const byId = new Map(people.map((p) => [p.id, p]))
    return {
      history: rows.map((r) => ({
        id: r.id,
        oldValue: r.oldValue,
        newValue: r.newValue,
        changedAt: r.changedAt,
        changedBy: r.changedBy ? (byId.get(r.changedBy) ?? { id: r.changedBy, name: null, email: null }) : null,
      })),
    }
  })

  // ---- build hosts (P1) ------------------------------------------------------------------
  app.get('/platform/build-hosts', async (req) => {
    await requireAdmin(req)
    const rows = await db.select().from(buildHosts).orderBy(desc(buildHosts.enabled), buildHosts.name)
    const hosts = await Promise.all(
      rows.map(async (r) => {
        const keys = await vault.listKeys('build_host', r.id).catch(() => [])
        return serializeHost(r, keys.some((k) => k.key === SSH_KEY), await runsInUse(app.redis, r.id, r.maxRuns))
      }),
    )
    const env = envBuildHost()
    const placing = !dbSettingsIgnored() && rows.some((r) => r.enabled)
    return {
      hosts,
      ignoreDb: dbSettingsIgnored(),
      // where runs go while no registry host is enabled
      fallback: { machine: env.name, configured: !!env.dockerHost, inUse: !placing },
      workerConcurrency: config.PIPELINE_WORKER_CONCURRENCY,
      totalRunSlots: rows.filter((r) => r.enabled && !r.draining).reduce((n, r) => n + r.maxRuns, 0),
    }
  })

  app.post('/platform/build-hosts', async (req, reply) => {
    const admin = await requireAdmin(req)
    const body = createSchema.parse(req.body)
    if (needsKey(body.dockerHost) && !body.sshPrivateKey) {
      throw errors.badRequest('ssh_key_required', 'An ssh:// build host needs the private key the server connects with.')
    }
    let row: BuildHostRow
    try {
      ;[row] = (await db
        .insert(buildHosts)
        .values({
          name: body.name,
          dockerHost: body.dockerHost,
          enabled: body.enabled ?? true,
          draining: body.draining ?? false,
          maxRuns: body.maxRuns ?? 3,
          buildSlots: body.buildSlots ?? 1,
          buildkitAddr: body.buildkitAddr ?? '',
          buildkitNetwork: body.buildkitNetwork ?? '',
          buildkitConcurrency: body.buildkitConcurrency ?? null,
          createdBy: admin.userId,
        })
        .returning()) as [BuildHostRow]
    } catch (err) {
      if (nameTaken(err)) throw errors.conflict('build_host_name_taken', `A build host named “${body.name}” already exists.`)
      throw err
    }
    if (body.sshPrivateKey) await vault.put(NIL_WORKSPACE, 'build_host', row.id, SSH_KEY, body.sshPrivateKey)
    if (body.sshPassphrase) await vault.put(NIL_WORKSPACE, 'build_host', row.id, SSH_PASSPHRASE, body.sshPassphrase)
    await writeAudit({
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      action: 'build_host.create',
      resourceType: 'build_host',
      resourceId: row.id,
      metadata: { name: row.name, machine: describeDockerHost(row.dockerHost), maxRuns: row.maxRuns },
      ip: req.ip,
    })
    await publishPlatformChange('build_hosts')
    reply.code(201)
    return { host: serializeHost(row, !!body.sshPrivateKey, 0) }
  })

  app.patch('/platform/build-hosts/:id', async (req) => {
    const admin = await requireAdmin(req)
    const { id } = req.params as { id: string }
    const before = await loadHost(id)
    const body = patchSchema.parse(req.body)
    const { sshPrivateKey, sshPassphrase, ...fields } = body
    const dockerHost = fields.dockerHost ?? before.dockerHost
    const storedKey = (await hostSecrets(id)).sshKey
    if (needsKey(dockerHost) && (sshPrivateKey === null || (sshPrivateKey === undefined && !storedKey))) {
      throw errors.badRequest('ssh_key_required', 'An ssh:// build host needs the private key the server connects with.')
    }
    let row: BuildHostRow
    try {
      ;[row] = (await db
        .update(buildHosts)
        .set({ ...fields, updatedAt: new Date().toISOString() })
        .where(eq(buildHosts.id, id))
        .returning()) as [BuildHostRow]
    } catch (err) {
      if (nameTaken(err)) throw errors.conflict('build_host_name_taken', `A build host named “${fields.name}” already exists.`)
      throw err
    }
    if (typeof sshPrivateKey === 'string') await vault.put(NIL_WORKSPACE, 'build_host', id, SSH_KEY, sshPrivateKey)
    if (sshPrivateKey === null) await vault.remove('build_host', id, SSH_KEY)
    if (typeof sshPassphrase === 'string' && sshPassphrase) await vault.put(NIL_WORKSPACE, 'build_host', id, SSH_PASSPHRASE, sshPassphrase)
    if (sshPassphrase === null || sshPrivateKey === null) await vault.remove('build_host', id, SSH_PASSPHRASE)
    const changed = Object.keys(fields).filter((k) => (before as Record<string, unknown>)[k] !== (row as Record<string, unknown>)[k])
    if (sshPrivateKey !== undefined) changed.push('sshPrivateKey')
    await writeAudit({
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      action: 'build_host.update',
      resourceType: 'build_host',
      resourceId: id,
      metadata: { name: row.name, changed },
      ip: req.ip,
    })
    await publishPlatformChange('build_hosts')
    const keys = await vault.listKeys('build_host', id).catch(() => [])
    return { host: serializeHost(row, keys.some((k) => k.key === SSH_KEY), await runsInUse(app.redis, id, row.maxRuns)) }
  })

  app.delete('/platform/build-hosts/:id', async (req, reply) => {
    const admin = await requireAdmin(req)
    const { id } = req.params as { id: string }
    const row = await loadHost(id)
    const busy = await runsInUse(app.redis, id, row.maxRuns)
    if (busy > 0) {
      throw errors.conflict('build_host_busy', `${busy} run${busy === 1 ? ' is' : 's are'} still building on ${row.name}. Drain it and wait for them to finish.`)
    }
    await db.delete(buildHosts).where(eq(buildHosts.id, id))
    await vault.remove('build_host', id, SSH_KEY).catch(() => {})
    await vault.remove('build_host', id, SSH_PASSPHRASE).catch(() => {})
    await writeAudit({
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      action: 'build_host.delete',
      resourceType: 'build_host',
      resourceId: id,
      metadata: { name: row.name },
      ip: req.ip,
    })
    await publishPlatformChange('build_hosts')
    reply.code(204)
  })

  /** Test credentials before saving. With `id` and no key, the stored key is used. */
  app.post('/platform/build-hosts/test', async (req) => {
    await requireAdmin(req)
    const body = testSchema.parse(req.body)
    const stored = body.id ? await hostSecrets(body.id) : { sshKey: null, sshPassphrase: null }
    const sshKey = body.sshPrivateKey ?? stored.sshKey
    if (needsKey(body.dockerHost) && !sshKey) {
      throw errors.badRequest('ssh_key_required', 'An ssh:// build host needs the private key the server connects with.')
    }
    const now = new Date().toISOString()
    const host = toRuntimeHost(
      {
        id: body.id ?? 'unsaved',
        name: body.name,
        dockerHost: body.dockerHost,
        enabled: true,
        draining: false,
        maxRuns: body.maxRuns ?? 3,
        buildSlots: body.buildSlots ?? 1,
        buildkitAddr: body.buildkitAddr ?? '',
        buildkitNetwork: body.buildkitNetwork ?? '',
        buildkitConcurrency: body.buildkitConcurrency ?? null,
        lastCheck: null,
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      },
      { sshKey, sshPassphrase: body.sshPassphrase ?? stored.sshPassphrase },
    )
    return { check: await checkHost(host) }
  })

  app.post('/platform/build-hosts/:id/test', async (req) => {
    await requireAdmin(req)
    const { id } = req.params as { id: string }
    const row = await loadHost(id)
    const check = await checkHost(toRuntimeHost(row, await hostSecrets(id)))
    await db.update(buildHosts).set({ lastCheck: check }).where(eq(buildHosts.id, id))
    return { check }
  })
}
