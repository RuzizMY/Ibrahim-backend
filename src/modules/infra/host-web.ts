import { createHash } from 'node:crypto'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { hostSites, hostWeb } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { sha512Crypt } from '../../lib/sha512-crypt.js'
import { config } from '../../config.js'
import { infraNodes } from '../../db/schema/infra.js'
import { certificateVerdict, resolveHost, type CertVerdict, type HostCertReport } from './cert-verdict.js'
import { awaitCommandResult, getNodePolicy, issueCommand, loadCommand } from './command-service.js'
import { osSupported } from './host.js'
import {
  CATALOG_IDS,
  PHP_PRESETS,
  PHP_VERSIONS,
  SITE_KINDS,
  canonicalJson,
  webRoot,
  type CatalogId,
} from './protocol.js'
import { versionAtLeast } from './releases.js'
import type { HostReport } from './schemas.js'
import { effectiveStatus, loadNode, type InfraNodeRow } from './service.js'

/**
 * docs/BARE_HOST.md W1 + W2 — nginx sites and the install catalog on a Fleet Agent host.
 *
 * The rows in `host_sites` are what the operator ASKED for; the agent renders the files
 * (agent-go/web_nginx.go). A write is applied on the host first and the row follows the
 * host: an apply the agent refused leaves the row as it was, so the table never claims a
 * configuration nginx is not running. An apply nobody answered in time is stored with
 * status `unknown` — the command is still queued and the agent will run it — and the UI
 * offers "Apply again".
 */

export const WEB_MIN_VERSION = '2.12.0'
/** T1 + W3 + W4: certificates, Apache/Caddy/Traefik, processes, snippets */
export const WEB_FEATURE_VERSION = '2.13.0'
const STATUS_CACHE_SECONDS = 20
const SITE_WAIT_SECONDS = 60
/** an ACME order (account, challenge, finalize) on top of the site write */
const SITE_TLS_WAIT_SECONDS = 150

/** What each catalog id does besides installing, shown before the operator confirms. */
export const CATALOG: Record<CatalogId, { label: string; group: 'Web servers' | 'Runtimes' | 'Tools'; effects: string[] }> = {
  nginx: {
    label: 'nginx',
    group: 'Web servers',
    effects: [
      'Owns ports 80 and 443 on this host (refused while another web server runs)',
      'Stops advertising its version (server_tokens off)',
      'Leaves the distribution’s default site alone',
    ],
  },
  apache: {
    label: 'Apache',
    group: 'Web servers',
    effects: [
      'Owns ports 80 and 443 on this host (refused while another web server is installed)',
      'Enables proxy, proxy_fcgi, rewrite, headers and ssl; ServerTokens Prod',
      'Certificates come from the Ibrahim agent (Let’s Encrypt)',
    ],
  },
  caddy: {
    label: 'Caddy',
    group: 'Web servers',
    effects: [
      'Owns ports 80 and 443 and gets its own certificates',
      'From Caddy’s signed repository, version held',
      'Ibrahim writes the main Caddyfile; the package sample is kept as Caddyfile.dist',
      'Password protection is not available on Caddy yet',
    ],
  },
  traefik: {
    label: 'Traefik',
    group: 'Web servers',
    effects: [
      'Owns ports 80 and 443 and gets its own certificates',
      'The official release binary, checked against a pinned SHA-256, runs as its own user',
      'Proxies and redirects only — PHP and static sites need nginx, Apache or Caddy',
    ],
  },
  'php@8.1': phpEntry('8.1'),
  'php@8.2': phpEntry('8.2'),
  'php@8.3': phpEntry('8.3'),
  'php@8.4': phpEntry('8.4'),
  'node@20': nodeEntry('20'),
  'node@22': nodeEntry('22'),
  'node@24': nodeEntry('24'),
  'java@17': javaEntry('17'),
  'java@21': javaEntry('21'),
  composer: {
    label: 'Composer',
    group: 'Tools',
    effects: ['From the distribution’s own repository; pulls in a PHP CLI if there is none'],
  },
}

function nodeEntry(major: string) {
  return {
    label: `Node.js ${major}`,
    group: 'Runtimes' as const,
    effects: ['From NodeSource’s repository after checking its pinned signing key', 'One Node.js major per host'],
  }
}

function javaEntry(major: string) {
  return {
    label: `Java ${major} (Temurin JDK)`,
    group: 'Runtimes' as const,
    effects: ['From the Adoptium repository after checking its pinned signing key', 'Several Java versions can sit side by side'],
  }
}

function phpEntry(v: string) {
  return {
    label: `PHP ${v}`,
    group: 'Runtimes' as const,
    effects: [
      'Adds Ondřej Surý’s PHP repository after checking its signing key against a pinned fingerprint',
      'FPM plus common extensions (mysql, pgsql, sqlite, curl, gd, mbstring, xml, zip, bcmath, intl, opcache)',
      'expose_php and allow_url_include off',
    ],
  }
}

// ---- support -----------------------------------------------------------------------------

const WEB_ACTIONS = ['host-package', 'web-site', 'web-server'] as const
/** what processes and snippets need beside the core three */
export const EXTRA_WEB_ACTIONS = ['host-process', 'host-process-control', 'web-snippet'] as const

export interface WebSupport {
  /** web-status can be read */
  status: boolean
  /** installs + sites can be sent */
  manage: boolean
  statusReason: string | null
  /** agent_too_old · offline · web_not_enabled · unsupported_os · os_not_reported · policy */
  manageBlock: { code: string; message: string; missingActions?: string[] } | null
}

export function webSupport(node: InfraNodeRow, allowedActions: string[]): WebSupport {
  const host = (node.host ?? null) as HostReport | null
  const caps = host?.capabilities ?? []
  const offline = effectiveStatus(node) === 'offline'

  let statusReason: string | null = null
  if (!node.agentTokenHash) statusReason = 'No agent is enrolled on this node.'
  else if (offline) statusReason = 'The agent is offline.'
  else if (!caps.includes('web.status'))
    statusReason = versionAtLeast(node.agentVersion, WEB_MIN_VERSION)
      ? 'This agent does not report web hosting — it runs on Linux only.'
      : `The agent is ${node.agentVersion ?? 'unknown'}; web hosting needs ${WEB_MIN_VERSION} or later. Update it from Fleet Agents → Updates.`

  let manageBlock: WebSupport['manageBlock'] = null
  const os = osSupported(host)
  const missing = WEB_ACTIONS.filter((a) => !allowedActions.includes(a))
  if (statusReason) manageBlock = { code: offline ? 'offline' : 'agent_too_old', message: statusReason }
  else if (!caps.includes('web.nginx'))
    manageBlock = {
      code: 'web_not_enabled',
      message:
        'The host owner has not allowed web hosting. Re-run the install command on the host with --allow-web (keep any other --allow-* flags it already had).',
    }
  else if (!os.ok)
    manageBlock = os.reason
      ? { code: 'unsupported_os', message: os.reason }
      : { code: 'os_not_reported', message: 'The agent has not reported this host’s distribution yet.' }
  else if (missing.length)
    manageBlock = {
      code: 'policy',
      message: `This node’s command policy does not allow ${missing.join(', ')}.`,
      missingActions: [...missing],
    }
  return { status: !statusReason, manage: !manageBlock, statusReason, manageBlock }
}

async function requireManage(workspaceId: string, node: InfraNodeRow): Promise<void> {
  const policy = await getNodePolicy(workspaceId, node.id)
  const s = webSupport(node, policy.allowedActions)
  if (s.manageBlock) throw errors.conflict(s.manageBlock.code, s.manageBlock.message)
}

// ---- site input --------------------------------------------------------------------------

const siteNameRe = /^[a-z0-9][a-z0-9-]{0,62}$/
const hostnameRe = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const hostsSchema = z
  .array(z.string().trim().toLowerCase().transform((h) => h.replace(/\.$/, '')))
  .min(1, 'a site needs at least one hostname')
  .max(100)
  .superRefine((hosts, ctx) => {
    hosts.forEach((h, i) => {
      if (h.length > 253 || !hostnameRe.test(h)) ctx.addIssue({ code: 'custom', path: [i], message: `"${h}" is not a hostname` })
    })
  })
  .transform((hosts) => [...new Set(hosts)])

const specSchema = z
  .object({
    root: webRoot.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    app: z.string().regex(siteNameRe).optional(),
    to: z.string().max(500).optional(),
    code: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).optional(),
    keepPath: z.boolean().optional(),
    phpVersion: z.enum(PHP_VERSIONS).optional(),
    preset: z.enum(PHP_PRESETS).optional(),
  })
  .strict()

const optionsInput = z
  .object({
    maxUploadMb: z.number().int().min(1).max(2048).optional(),
    securityHeaders: z.boolean().optional(),
    /** password in, crypt hash stored; `password` omitted on an edit keeps the stored hash */
    basicAuth: z
      .object({ user: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), password: z.string().min(8).max(200).optional() })
      .nullable()
      .optional(),
  })
  .strict()

const tlsInput = z
  .object({ enabled: z.boolean(), forceHttps: z.boolean().optional(), email: z.string().email().max(254).optional() })
  .strict()
  .refine((t) => t.enabled || !t.forceHttps, 'forcing HTTPS needs HTTPS on')

export const createSiteSchema = z.object({
  name: z.string().regex(siteNameRe, 'lowercase letters, digits and -, up to 63'),
  hosts: hostsSchema,
  kind: z.enum(SITE_KINDS),
  spec: specSchema.default({}),
  options: optionsInput.default({}),
  tls: tlsInput.optional(),
})
export const updateSiteSchema = z.object({
  hosts: hostsSchema.optional(),
  kind: z.enum(SITE_KINDS).optional(),
  spec: specSchema.optional(),
  options: optionsInput.optional(),
  tls: tlsInput.nullable().optional(),
})

type Spec = z.infer<typeof specSchema>
interface StoredOptions {
  maxUploadMb?: number
  securityHeaders?: boolean
  basicAuth?: { user: string; hash: string }
}

/** Fill defaults and keep only the fields this kind reads, then check what it needs. */
export function normalizeSpec(name: string, kind: (typeof SITE_KINDS)[number], spec: Spec): Spec {
  switch (kind) {
    case 'static':
      return { root: spec.root ?? `/srv/www/${name}` }
    case 'proxy':
      if (spec.app) return { app: spec.app }
      if (!spec.port) throw errors.badRequest('invalid_site', 'A proxy site needs the local port its app listens on, or an app name')
      return { port: spec.port }
    case 'redirect': {
      if (!spec.to || !/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~%/+=&?#-]*)?$/.test(spec.to))
        throw errors.badRequest('invalid_site', 'A redirect needs a plain http(s) URL to send people to')
      if (spec.keepPath && spec.to.split('/').length > 3)
        throw errors.badRequest('invalid_site', 'Keeping the path appends it to the target, so the target must be scheme://host only')
      return { to: spec.to, code: spec.code ?? 301, ...(spec.keepPath ? { keepPath: true } : {}) }
    }
    case 'php':
      if (name.length > 28)
        throw errors.badRequest('invalid_site', 'A PHP site name is at most 28 characters — its Linux user is web-<name>')
      if (!spec.phpVersion) throw errors.badRequest('invalid_site', 'A PHP site needs a PHP version')
      return { root: spec.root ?? `/srv/www/${name}`, phpVersion: spec.phpVersion, preset: spec.preset ?? 'plain' }
  }
}

function resolveOptions(input: z.infer<typeof optionsInput> | undefined, previous: StoredOptions): StoredOptions {
  if (!input) return previous
  const out: StoredOptions = {}
  if (input.maxUploadMb !== undefined) out.maxUploadMb = input.maxUploadMb
  else if (previous.maxUploadMb !== undefined) out.maxUploadMb = previous.maxUploadMb
  if (input.securityHeaders !== undefined) out.securityHeaders = input.securityHeaders
  else if (previous.securityHeaders !== undefined) out.securityHeaders = previous.securityHeaders
  if (input.basicAuth === undefined) {
    if (previous.basicAuth) out.basicAuth = previous.basicAuth
  } else if (input.basicAuth) {
    const { user, password } = input.basicAuth
    if (password) out.basicAuth = { user, hash: sha512Crypt(password) }
    else if (previous.basicAuth) out.basicAuth = { user, hash: previous.basicAuth.hash }
    else throw errors.badRequest('invalid_site', 'Basic auth needs a password (8 characters or more)')
  }
  return out
}

type SiteRow = typeof hostSites.$inferSelect

export function serializeSite(row: SiteRow) {
  const options = (row.options ?? {}) as StoredOptions
  return {
    id: row.id,
    nodeId: row.nodeId,
    name: row.name,
    hosts: row.hosts,
    kind: row.kind,
    spec: row.spec,
    // the hash never leaves the plane; the UI only needs to know there is one
    options: { ...options, basicAuth: options.basicAuth ? { user: options.basicAuth.user } : null },
    tls: (row.tls as StoredTLS | null) ?? null,
    snippet: {
      text: row.snippet ?? '',
      /** what an approver sends back: the hash of exactly the text they read */
      hash: snippetHash(row),
      editedBy: row.snippetBy,
      approved: snippetApproved(row),
      approvedBy: (row.snippetApproval as Approval | null)?.approvedBy ?? null,
      applied: Boolean(row.snippet || row.snippetAppliedHash) && row.snippetAppliedHash === snippetHash(row),
    },
    status: row.status,
    lastError: row.lastError,
    appliedAt: row.appliedAt,
    inSync: row.appliedHash === hashParams(paramsFor(row)),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

interface StoredTLS {
  enabled: boolean
  forceHttps?: boolean
  email?: string
}

export interface Approval {
  approvedBy: string
  approvedAt: string
  hash: string
}

function paramsFor(row: Pick<SiteRow, 'name' | 'hosts' | 'kind' | 'spec' | 'options' | 'tls'>) {
  const tls = row.tls as StoredTLS | null
  return {
    // no `server`: the agent uses the one server the host runs, and names a mismatch
    name: row.name,
    hosts: row.hosts,
    kind: row.kind,
    spec: row.spec as Spec,
    options: row.options as StoredOptions,
    // the CA is read at send time, so a site written before T1 hashes exactly as it did
    ...(tls?.enabled ? { tls: { ...tls, ca: config.HOST_ACME_CA } } : {}),
  }
}

export const snippetHash = (row: Pick<SiteRow, 'name' | 'snippet'>) =>
  createHash('sha256').update(canonicalJson({ site: row.name, text: row.snippet ?? '' })).digest('hex')

const snippetApproved = (row: SiteRow) => {
  const a = row.snippetApproval as Approval | null
  return Boolean(a && a.hash === snippetHash(row))
}

const hashParams = (p: unknown) => createHash('sha256').update(canonicalJson(p)).digest('hex')

// ---- apply -------------------------------------------------------------------------------

interface ApplyOutcome {
  state: 'applied' | 'refused' | 'unknown'
  message: string | null
  detail: string[]
  tls: { state: string; notAfter?: string; error?: string; errorType?: string } | null
}

async function sendSite(
  app: FastifyInstance,
  workspaceId: string,
  nodeId: string,
  userId: string,
  params: Record<string, unknown>,
  ip?: string,
): Promise<ApplyOutcome> {
  const wait = (params.tls as StoredTLS | undefined)?.enabled ? SITE_TLS_WAIT_SECONDS : SITE_WAIT_SECONDS
  const { row } = await issueCommand({
    redis: app.redis,
    workspaceId,
    nodeId,
    action: 'web-site',
    params,
    actor: { type: 'user', id: userId },
    timeoutMs: wait * 1000,
    ip,
  })
  const res = await awaitCommandResult(row.id, wait + 5)
  await app.redis.del(statusKey(nodeId))
  if (res.status === 'ok') {
    let detail: string[] = []
    let tls: ApplyOutcome['tls'] = null
    try {
      const parsed = JSON.parse(res.stdout) as { detail?: string[]; tls?: ApplyOutcome['tls'] }
      detail = parsed.detail ?? []
      tls = parsed.tls ?? null
    } catch {
      /* an empty answer is still an applied site */
    }
    return { state: 'applied', message: null, detail, tls }
  }
  if (res.status === 'timeout' && res.stderr === 'wait budget elapsed')
    return {
      state: 'unknown',
      message: 'The agent has not answered yet. The change is queued and will be applied when it does; check again shortly.',
      detail: [],
      tls: null,
    }
  return { state: 'refused', message: res.stderr || res.stdout || `the agent answered ${res.status}`, detail: [], tls: null }
}

async function ensureHostWeb(workspaceId: string, nodeId: string): Promise<void> {
  await db.insert(hostWeb).values({ nodeId, workspaceId, server: 'nginx' }).onConflictDoNothing()
}

function assertHostsFree(sites: SiteRow[], hosts: string[], exceptId?: string): void {
  for (const s of sites) {
    if (s.id === exceptId) continue
    const clash = s.hosts.find((h) => hosts.includes(h))
    if (clash) throw errors.conflict('host_in_use', `${clash} is already served by site ${s.name} on this host`)
  }
}

async function loadSite(workspaceId: string, nodeId: string, siteId: string): Promise<SiteRow> {
  if (!z.string().uuid().safeParse(siteId).success) throw errors.notFound('site', siteId)
  const [row] = await db
    .select()
    .from(hostSites)
    .where(and(eq(hostSites.id, siteId), eq(hostSites.nodeId, nodeId), eq(hostSites.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('site', siteId)
  return row
}

const statusKey = (nodeId: string) => `web-status:${nodeId}`

/** One verdict per hostname of every site with HTTPS on, the DNS lookups in parallel. */
async function siteVerdicts(
  workspaceId: string,
  node: InfraNodeRow,
  server: string | null,
  certs: HostCertReport[],
): Promise<Record<string, CertVerdict[]>> {
  const sites = await db
    .select()
    .from(hostSites)
    .where(and(eq(hostSites.nodeId, node.id), eq(hostSites.workspaceId, workspaceId)))
  const [n] = await db.select({ publicAddress: infraNodes.publicAddress }).from(infraNodes).where(eq(infraNodes.id, node.id)).limit(1)
  const out: Record<string, CertVerdict[]> = {}
  await Promise.all(
    sites.map(async (s) => {
      const tlsOn = Boolean((s.tls as StoredTLS | null)?.enabled)
      out[s.id] = await Promise.all(
        s.hosts.map(async (host) =>
          certificateVerdict({
            host,
            tlsEnabled: tlsOn,
            server,
            cert: certs.find((c) => c.host === host && c.site === s.name) ?? null,
            dns: tlsOn ? await resolveHost(host) : null,
            publicAddress: n?.publicAddress ?? null,
          }),
        ),
      )
    }),
  )
  return out
}

/** Refuse (409 policy) unless the node's policy lists every action named. */
export async function requireActions(workspaceId: string, node: InfraNodeRow, actions: string[]): Promise<void> {
  await requireManage(workspaceId, node)
  const policy = await getNodePolicy(workspaceId, node.id)
  const missing = actions.filter((a) => !policy.allowedActions.includes(a as never))
  if (missing.length) throw errors.conflict('policy', `This node’s command policy does not allow ${missing.join(', ')}.`)
  const caps = ((node.host ?? null) as HostReport | null)?.capabilities ?? []
  if (!versionAtLeast(node.agentVersion, WEB_FEATURE_VERSION) || !caps.includes('host.process'))
    throw errors.conflict('agent_too_old', `This needs agent ${WEB_FEATURE_VERSION} or later with --allow-web.`)
}

// ---- routes ------------------------------------------------------------------------------

export function registerWebRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    nodeId: string,
    metadata: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'node',
      resourceId: nodeId,
      metadata,
      ip: req.ip,
    })

  /** Support + the stored sites. Free: reads the DB and the stored heartbeat only. */
  app.get('/infra/nodes/:id/web', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    const policy = await getNodePolicy(req.workspaceId!, id)
    const sites = await db
      .select()
      .from(hostSites)
      .where(and(eq(hostSites.nodeId, id), eq(hostSites.workspaceId, req.workspaceId!)))
      .orderBy(hostSites.name)
    const [server] = await db.select().from(hostWeb).where(eq(hostWeb.nodeId, id)).limit(1)
    return {
      support: webSupport(node, policy.allowedActions),
      minVersion: WEB_MIN_VERSION,
      server: server?.server ?? null,
      sites: sites.map(serializeSite),
      catalog: CATALOG_IDS.map((cid) => ({ id: cid, ...CATALOG[cid] })),
    }
  })

  /** Live: what the host runs. Issues `web-status` (always allowed), cached 20s. */
  app.get('/infra/nodes/:id/web/status', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const refresh = ['1', 'true'].includes(String((req.query as { refresh?: unknown }).refresh ?? ''))
    const node = await loadNode(req.workspaceId!, id)
    const support = webSupport(node, [])
    if (!support.status) throw errors.conflict('web_status_unavailable', support.statusReason ?? 'unavailable')
    if (!refresh) {
      const cached = await app.redis.get(statusKey(id))
      if (cached) return JSON.parse(cached)
    }
    const { row } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'web-status',
      params: {},
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: 60_000,
    })
    const res = await awaitCommandResult(row.id, 45)
    if (res.status !== 'ok')
      throw errors.conflict(
        'web_status_failed',
        res.status === 'timeout' ? 'The agent did not answer in time. Try again.' : `The agent could not read the web server: ${res.stderr}`,
      )
    let report: unknown
    try {
      report = JSON.parse(res.stdout)
    } catch {
      throw errors.conflict('web_status_unreadable', 'The agent answered with something that is not a status report')
    }
    const r = report as { server?: string; certs?: HostCertReport[] }
    if (r.server) {
      await db
        .insert(hostWeb)
        .values({ nodeId: id, workspaceId: req.workspaceId!, server: r.server })
        .onConflictDoUpdate({ target: hostWeb.nodeId, set: { server: r.server, updatedAt: new Date().toISOString() } })
    }
    const verdicts = await siteVerdicts(req.workspaceId!, node, r.server ?? null, r.certs ?? [])
    const answer = { observedAt: new Date().toISOString(), report, verdicts }
    await app.redis.set(statusKey(id), JSON.stringify(answer), 'EX', STATUS_CACHE_SECONDS)
    return answer
  })

  // ---- snippets (W4): free text, dual control -------------------------------------------------

  /** Save the draft. Any change leaves an earlier approval no longer matching. */
  app.put('/infra/nodes/:id/web/sites/:siteId/snippet', { preHandler: guards.write }, async (req) => {
    const { id, siteId } = req.params as { id: string; siteId: string }
    const body = z.object({ text: z.string().max(16_384) }).parse(req.body ?? {})
    await loadNode(req.workspaceId!, id)
    const current = await loadSite(req.workspaceId!, id, siteId)
    const [row] = await db
      .update(hostSites)
      .set({ snippet: body.text, snippetBy: req.auth!.userId, updatedAt: new Date().toISOString() })
      .where(eq(hostSites.id, current.id))
      .returning()
    await audit(req, 'node.site_snippet_edit', id, { site: current.name, hash: snippetHash(row!) })
    return { site: serializeSite(row!) }
  })

  /**
   * A second admin approves exactly the text they see, and it is applied in the same act
   * — issued as requested by whoever wrote it, approved by this admin. The agent checks it
   * with the server's own config test and puts the previous snippet back on a refusal.
   */
  app.post('/infra/nodes/:id/web/sites/:siteId/snippet/approve', { preHandler: guards.admin }, async (req) => {
    const { id, siteId } = req.params as { id: string; siteId: string }
    const body = z.object({ hash: z.string().length(64) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireActions(req.workspaceId!, node, ['web-snippet'])
    const current = await loadSite(req.workspaceId!, id, siteId)
    const hash = snippetHash(current)
    if (body.hash !== hash) throw errors.conflict('snippet_changed', 'The snippet changed since you read it — review it again')
    const author = current.snippetBy
    if (!author) throw errors.conflict('nothing_to_approve', 'This site has no snippet draft')
    if (author === req.auth!.userId)
      throw errors.conflict('approval_self', 'Somebody other than the person who wrote the snippet must approve it')
    const approval: Approval = { approvedBy: req.auth!.userId, approvedAt: new Date().toISOString(), hash }
    const { row: cmd } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'web-snippet',
      params: { name: current.name, text: current.snippet ?? '' },
      actor: { type: 'user', id: author },
      approvedBy: req.auth!.userId,
      timeoutMs: 60_000,
      ip: req.ip,
      fromHostRoute: true,
    })
    const res = await awaitCommandResult(cmd.id, 65)
    await app.redis.del(statusKey(id))
    const ok = res.status === 'ok'
    const [row] = await db
      .update(hostSites)
      .set({
        snippetApproval: approval,
        ...(ok ? { snippetAppliedHash: hash, lastError: null } : { lastError: res.stderr || res.status }),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(hostSites.id, current.id))
      .returning()
    await audit(req, 'node.site_snippet_approve', id, { site: current.name, hash, author, applied: ok })
    if (!ok)
      throw errors.conflict(
        res.status === 'timeout' ? 'apply_pending' : 'snippet_refused',
        res.status === 'timeout' ? 'The agent has not answered yet; the approved snippet is queued.' : res.stderr || 'The server refused the directives',
      )
    return { site: serializeSite(row!) }
  })

  /**
   * Install (editor) or remove (admin) one catalog item. 202 at once — an apt install
   * takes minutes — and the result is read from GET …/host/runs/:commandId.
   */
  app.post('/infra/nodes/:id/web/packages', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = z.object({ id: z.enum(CATALOG_IDS), remove: z.boolean().optional() }).parse(req.body ?? {})
    if (body.remove && req.memberRole !== 'admin' && req.memberRole !== 'owner') {
      throw errors.forbidden('Removing software is admin-only')
    }
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const { row } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'host-package',
      params: { id: body.id, ...(body.remove ? { remove: true } : {}) },
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: 600_000,
      ip: req.ip,
    })
    await app.redis.del(statusKey(id))
    return reply.status(202).send({ commandId: row.id })
  })

  /** One host-package run: state, and the agent's JSON once it finished. */
  app.get('/infra/nodes/:id/host/runs/:commandId', { preHandler: guards.read }, async (req) => {
    const { id, commandId } = req.params as { id: string; commandId: string }
    if (!z.string().uuid().safeParse(commandId).success) throw errors.badRequest('invalid_command', 'commandId must be a uuid')
    await loadNode(req.workspaceId!, id)
    const cmd = await loadCommand(req.workspaceId!, commandId)
    if (cmd.nodeId !== id || cmd.action !== 'host-package') throw errors.notFound('command', commandId)
    const done = !['pending', 'dispatched'].includes(cmd.status)
    let result: unknown = null
    if (done && cmd.status === 'ok' && cmd.result?.stdout) {
      try {
        result = JSON.parse(cmd.result.stdout)
      } catch {
        result = null
      }
    }
    if (done) await app.redis.del(statusKey(id))
    return {
      commandId,
      action: cmd.action,
      params: cmd.params,
      status: cmd.status,
      done,
      result,
      error: done && cmd.status !== 'ok' ? cmd.result?.stderr || cmd.result?.stdout || cmd.status : null,
    }
  })

  app.post('/infra/nodes/:id/web/sites', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSiteSchema.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const existing = await db.select().from(hostSites).where(eq(hostSites.nodeId, id))
    if (existing.some((s) => s.name === body.name)) throw errors.conflict('site_exists', `A site named ${body.name} already exists on this host`)
    assertHostsFree(existing, body.hosts)

    const spec = normalizeSpec(body.name, body.kind, body.spec)
    const options = resolveOptions(body.options, {})
    const tls = body.tls?.enabled ? body.tls : null
    const draft = { name: body.name, hosts: body.hosts, kind: body.kind, spec, options, tls }
    const params = paramsFor(draft)
    const outcome = await sendSite(app, req.workspaceId!, id, req.auth!.userId, params, req.ip)
    if (outcome.state === 'refused') throw errors.conflict('site_refused', outcome.message ?? 'The agent refused the site')

    await ensureHostWeb(req.workspaceId!, id)
    const now = new Date().toISOString()
    const [row] = await db
      .insert(hostSites)
      .values({
        workspaceId: req.workspaceId!,
        nodeId: id,
        ...draft,
        appliedHash: hashParams(params),
        status: outcome.state === 'applied' ? 'applied' : 'unknown',
        lastError: outcome.state === 'unknown' ? outcome.message : null,
        appliedAt: outcome.state === 'applied' ? now : null,
        createdBy: req.auth!.userId,
      })
      .returning()
    await audit(req, 'node.site_create', id, { site: body.name, hosts: body.hosts, kind: body.kind })
    return reply.status(201).send({ site: serializeSite(row!), detail: outcome.detail, pending: outcome.message, tls: outcome.tls })
  })

  app.patch('/infra/nodes/:id/web/sites/:siteId', { preHandler: guards.write }, async (req) => {
    const { id, siteId } = req.params as { id: string; siteId: string }
    const body = updateSiteSchema.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const current = await loadSite(req.workspaceId!, id, siteId)
    const kind = body.kind ?? (current.kind as (typeof SITE_KINDS)[number])
    const hosts = body.hosts ?? current.hosts
    if (body.hosts) assertHostsFree(await db.select().from(hostSites).where(eq(hostSites.nodeId, id)), hosts, current.id)
    // a kind change starts from the new kind's defaults rather than carrying fields it does not read
    const baseSpec = body.kind && body.kind !== current.kind ? {} : (current.spec as Spec)
    const spec = normalizeSpec(current.name, kind, { ...baseSpec, ...(body.spec ?? {}) })
    const options = resolveOptions(body.options, current.options as StoredOptions)
    const tls = body.tls === undefined ? (current.tls as StoredTLS | null) : body.tls?.enabled ? body.tls : null
    const draft = { name: current.name, hosts, kind, spec, options, tls }
    const params = paramsFor(draft)

    const outcome = await sendSite(app, req.workspaceId!, id, req.auth!.userId, params, req.ip)
    if (outcome.state === 'refused') {
      // the agent put the previous files back, so the row keeps describing them
      await db
        .update(hostSites)
        .set({ lastError: outcome.message, updatedAt: new Date().toISOString() })
        .where(eq(hostSites.id, current.id))
      throw errors.conflict('site_refused', outcome.message ?? 'The agent refused the change')
    }
    const now = new Date().toISOString()
    const [row] = await db
      .update(hostSites)
      .set({
        hosts,
        kind,
        spec,
        options,
        tls,
        appliedHash: hashParams(params),
        status: outcome.state === 'applied' ? 'applied' : 'unknown',
        lastError: outcome.state === 'unknown' ? outcome.message : null,
        ...(outcome.state === 'applied' ? { appliedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(hostSites.id, current.id))
      .returning()
    await audit(req, 'node.site_update', id, { site: current.name, hosts, kind })
    return { site: serializeSite(row!), detail: outcome.detail, pending: outcome.message, tls: outcome.tls }
  })

  /** Send the stored site again — after `unknown`, or after somebody changed the host by hand. */
  app.post('/infra/nodes/:id/web/sites/:siteId/apply', { preHandler: guards.write }, async (req) => {
    const { id, siteId } = req.params as { id: string; siteId: string }
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const current = await loadSite(req.workspaceId!, id, siteId)
    const params = paramsFor(current)
    const outcome = await sendSite(app, req.workspaceId!, id, req.auth!.userId, params, req.ip)
    const now = new Date().toISOString()
    const [row] = await db
      .update(hostSites)
      .set({
        status: outcome.state === 'applied' ? 'applied' : outcome.state === 'unknown' ? 'unknown' : 'failed',
        lastError: outcome.message,
        ...(outcome.state === 'applied' ? { appliedAt: now, appliedHash: hashParams(params) } : {}),
        updatedAt: now,
      })
      .where(eq(hostSites.id, current.id))
      .returning()
    if (outcome.state === 'refused') throw errors.conflict('site_refused', outcome.message ?? 'The agent refused the site')
    return { site: serializeSite(row!), detail: outcome.detail, pending: outcome.message, tls: outcome.tls }
  })

  /** Remove the site's nginx file and PHP pool. Its files and Linux user stay. */
  app.delete('/infra/nodes/:id/web/sites/:siteId', { preHandler: guards.write }, async (req, reply) => {
    const { id, siteId } = req.params as { id: string; siteId: string }
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const current = await loadSite(req.workspaceId!, id, siteId)
    const outcome = await sendSite(app, req.workspaceId!, id, req.auth!.userId, { name: current.name, hosts: [], remove: true }, req.ip)
    if (outcome.state === 'refused') throw errors.conflict('site_refused', outcome.message ?? 'The agent refused to remove the site')
    if (outcome.state === 'unknown') throw errors.conflict('apply_pending', outcome.message ?? 'The agent has not answered yet')
    await db.delete(hostSites).where(eq(hostSites.id, current.id))
    await audit(req, 'node.site_delete', id, { site: current.name })
    return reply.status(204).send()
  })

  /** Reload or restart nginx (the agent runs `nginx -t` first and refuses on failure). */
  app.post('/infra/nodes/:id/web/server', { preHandler: guards.write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = z.object({ op: z.enum(['reload', 'restart', 'renew']) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireManage(req.workspaceId!, node)
    const { row } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'web-server',
      params: { op: body.op },
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: body.op === 'renew' ? 600_000 : 60_000,
      ip: req.ip,
    })
    const res = await awaitCommandResult(row.id, body.op === 'renew' ? 300 : 60)
    await app.redis.del(statusKey(id))
    if (res.status !== 'ok') throw errors.conflict('web_server_failed', res.stderr || `the agent answered ${res.status}`)
    return { ok: true, message: res.stdout }
  })
}
