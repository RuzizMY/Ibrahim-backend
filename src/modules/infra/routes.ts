import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { appendCommandOutput, commandOutputSchema } from './command-output.js'
import { completeOnboarding, onboardingOf } from './onboarding.js'
import { registerHostRoutes } from './host.js'
import { registerWebRoutes } from './host-web.js'
import { registerProcessRoutes } from './host-processes.js'
import { registerDatabaseRoutes } from './host-databases.js'
import { registerBackupRoutes } from '../backups/routes.js'
import { listScope } from '../teams/list-scope.js'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraFleetTokens, infraNodes } from '../../db/schema/infra.js'
import { publishTokenRevocation } from '../telemetry/token-cache.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { vault } from '../../lib/vault.js'
import { getMemberRole } from '../../plugins/auth.js'
import { openStream } from '../realtime/routes.js'
import {
  agentSelftestSchema,
  createAgentRolloutSchema,
  resumeAgentRolloutSchema,
  agentCommandResultSchema,
  agentCredentialSchema,
  agentIngestSchema,
  agentLogsSchema,
  agentRegisterSchema,
  commandListQuerySchema,
  completeTransferSchema,
  costQuerySchema,
  createFleetTokenSchema,
  createNodeSchema,
  filePathQuerySchema,
  fileReadQuerySchema,
  fileWriteSchema,
  k8sNamespaceQuerySchema,
  logsQuerySchema,
  metricsQuerySchema,
  nodePolicySchema,
  patchNodeSchema,
  recordPartSchema,
  resignPartsSchema,
  startTransferSchema,
  terminalBodySchema,
  transferListQuerySchema,
  type ContainerStat,
  type HostReport,
  type ProcessStat,
} from './schemas.js'
import { drainCommands, isAgentConnected, loadLogRequest, storeLogRequest } from './commands.js'
import { TERMINAL_ACTION, commandRequestSchema } from './protocol.js'
import {
  activeCredential,
  isoTimestamp,
  issueNodeCredential,
  revokeNodeCredentials,
  serializeCredential,
  verifySelftestProof,
} from './credentials.js'
import { listAgentReleases, loadVerifiedRelease, releasePublicKey } from './releases.js'
import {
  cancelRollout,
  createRollout,
  fleetUpgradeView,
  listRollouts,
  loadRolloutDetail,
  pauseRollout,
  resumeRollout,
} from './rollouts.js'
import { agentWsUrl } from './agent-ws.js'
import {
  commandChannel,
  getNodePolicy,
  issueCommand,
  listNodeCommands,
  loadCommand,
  markDispatched,
  putNodePolicy,
  recordCommandResult,
  workspacePublicKey,
} from './command-service.js'
import { listDeployments, listEvents, listNamespaces, listPods } from './k8s.js'
import { agentTelemetryConfig, bindAgentPlatform, recordCollectorReport } from '../telemetry/collectors.js'
import { storeTerminalSession, terminalWsUrl, type TerminalMode } from './terminal.js'
import {
  abortTransfer,
  completeUpload,
  deleteFile,
  listFiles,
  listTransfers,
  loadTransfer,
  readFile,
  recordPart,
  refreshTransfer,
  resignParts,
  serializeTransfer,
  startDownload,
  startUpload,
  storageConfigured,
  writeFile,
} from './files.js'
import {
  applyHeartbeat,
  effectiveStatus,
  estimateCost,
  getNodeMetricSeries,
  loadNode,
  mintFleetToken,
  mintJoinToken,
  nodeByAgentToken,
  registerAgent,
  writeNodeMetrics,
  type InfraNodeRow,
} from './service.js'

/** §14.1 infrastructure-management API (plan 16). */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const CONTAINER_STATE_LIMIT = 60

const serialize = (row: InfraNodeRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  roleTags: row.roleTags,
  agentVersion: row.agentVersion,
  status: effectiveStatus(row),
  lastSeenAt: row.lastSeenAt,
  cloud: row.cloud,
  ssh: row.ssh,
  enrolled: Boolean(row.agentTokenHash),
  containerCount: Array.isArray(row.containers) ? row.containers.length : 0,
  // the agent reports stopped containers too (`?all=1`), and "12 containers" on a host
  // running two of them is a misleading headline
  runningContainerCount: Array.isArray(row.containers)
    ? (row.containers as ContainerStat[]).filter((c) => String(c?.status ?? '').toLowerCase().startsWith('running')).length
    : 0,
  // name + status only: enough to draw one cell per container on the fleet list
  // without shipping every node's full stats in a list response
  containerStates: Array.isArray(row.containers)
    ? (row.containers as ContainerStat[]).slice(0, CONTAINER_STATE_LIMIT).map((c) => ({
        name: String(c?.name ?? ''),
        status: String(c?.status ?? ''),
        ...(c?.health ? { health: c.health } : {}),
      }))
    : [],
  host: (row.host as HostReport | null) ?? null,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Bearer agent-token auth for the agent-facing endpoints (no workspace/role). */
async function authAgent(req: FastifyRequest): Promise<InfraNodeRow> {
  const bearer = req.headers.authorization
  const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length) : null
  const node = token ? await nodeByAgentToken(token) : null
  if (!node) throw errors.unauthorized('Invalid agent token')
  return node
}

export async function infraRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]

  // §20: node log-stream channel — any workspace member who owns the request may subscribe
  app.realtime.registerAuthorizer('node-logs', async (channel, ctx) => {
    const requestId = channel.slice('node-logs:'.length)
    const meta = await loadLogRequest(app.redis, requestId)
    if (!meta) return false
    return meta.userId === ctx.userId || (await getMemberRole(meta.workspaceId, ctx.userId)) !== null
  })

  // PLAN_2 P0: per-node command lifecycle channel. Named `node-commands:{nodeId}` rather
  // than PLAN_2's `infra:commands:{nodeId}` — the hub keys authorizers on the segment
  // before the first ':', so an `infra:` prefix would authorize every future infra channel
  // at once. Membership in the node's workspace is the subscribe check.
  app.realtime.registerAuthorizer('node-commands', async (channel, ctx) => {
    const nodeId = channel.slice('node-commands:'.length)
    if (!UUID_RE.test(nodeId)) return false
    const [row] = await db
      .select({ workspaceId: infraNodes.workspaceId })
      .from(infraNodes)
      .where(eq(infraNodes.id, nodeId))
      .limit(1)
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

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
      resourceType: 'node',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  const storeSshKey = async (workspaceId: string, nodeId: string, key: string): Promise<void> => {
    await vault.put(workspaceId, 'node', nodeId, 'ssh_private_key', key)
  }

  // ---- agent enrollment + ingest (§14.1 task 1) -------------------------------------

  app.post('/infra/agent/register', async (req, reply) => {
    const body = agentRegisterSchema.parse(req.body)
    const platform = body.platform ?? 'linux'
    // T5: Windows ships last and behind a flag (PLAN_7 §55.18). Refusing at enrollment
    // rather than silently enrolling it as Linux is the difference between "not yet"
    // and a host quietly collecting nothing.
    if (platform === 'windows' && !config.AGENT_WINDOWS_ENABLED) {
      throw errors.badRequest('windows_agent_disabled', 'Windows agents are disabled — set AGENT_WINDOWS_ENABLED=1 on the plane')
    }
    // The fleet path names the node after the host, and every shipped agent already
    // reports it in `resource` (PLAN_7 T5 `selfResource()`) — so no agent change is
    // needed to enroll through a fleet token.
    const result = await registerAgent(body.joinToken, body.agentVersion, {
      hostName: body.resource?.['host.name'] ?? null,
      publicAddress: req.ip,
    })
    if (!result) throw errors.unauthorized('Invalid, consumed, expired or exhausted enrollment token')
    // A fleet token can carry the environment for hosts booted from an image that has
    // no per-instance config to put it in. An agent that states its own always wins.
    const fleetEnvironment = result.node.fleetTokenId
      ? (
          await db
            .select({ environment: infraFleetTokens.environment })
            .from(infraFleetTokens)
            .where(eq(infraFleetTokens.id, result.node.fleetTokenId))
            .limit(1)
        )[0]?.environment ?? undefined
      : undefined
    // T5: bind the platform + cluster and seed a starting source, so `helm install`
    // and `docker run` end with logs arriving rather than with a form to fill in
    const binding = await bindAgentPlatform(result.node, {
      platform,
      clusterName: body.clusterName,
      environment: body.environment ?? fleetEnvironment,
      resource: body.resource,
      agentVersion: body.agentVersion,
    }).catch((err: Error) => {
      // enrollment must survive a data-plane hiccup: a node that cannot be given a
      // collector row still has an agent, a token and a command channel
      req.log.warn({ err: err.message, nodeId: result.node.id }, 'collector binding failed at enrollment')
      return null
    })
    // P1: the agent generates its keypair on the host and registers the public half here;
    // v1 agents omit it and stay on the HTTP poll path with token-only auth
    const credential = body.publicKey
      ? await issueNodeCredential(result.node.workspaceId, result.node.id, body.publicKey)
      : null
    // docs/BARE_HOST.md B0 — a server Ibrahim created becomes usable the moment it
    // enrolls. Best-effort: it records its own failure on the node.
    if (onboardingOf(result.node) && !onboardingOf(result.node)?.completedAt) {
      await completeOnboarding(result.node, req.log).catch((err: Error) =>
        req.log.warn({ err: err.message, nodeId: result.node.id }, 'server onboarding failed'),
      )
    }
    return reply.status(201).send({
      nodeId: result.node.id,
      agentToken: result.agentToken,
      intervalSeconds: config.INFRA_AGENT_INTERVAL_SECONDS,
      wsUrl: agentWsUrl(),
      credential: credential ? serializeCredential(credential) : null,
      platform,
      clusterId: binding?.clusterId ?? null,
      // the agent logs this: a chart installed with a cluster name nobody registered
      // still ships logs, but they will not join to a cluster page until it is
      clusterUnbound: binding?.clusterUnbound ?? false,
    })
  })

  // P1: agent-initiated credential rotation — a new key before the current one expires,
  // authenticated by the agent token it already holds. Rotation revokes the previous key.
  app.post('/infra/agent/credential', async (req) => {
    const node = await authAgent(req)
    const { publicKey } = agentCredentialSchema.parse(req.body)
    const credential = await issueNodeCredential(node.workspaceId, node.id, publicKey)
    await writeAudit({
      workspaceId: node.workspaceId,
      actorId: null,
      action: 'node.credential_rotate',
      resourceType: 'node',
      resourceId: node.id,
      metadata: { credentialId: credential.id, expiresAt: credential.expiresAt },
      ip: req.ip,
    })
    return serializeCredential(credential)
  })

  app.post('/infra/agent/ingest', async (req) => {
    const node = await authAgent(req)
    const body = agentIngestSchema.parse(req.body)
    // Heartbeat FIRST: metric points ride to ES best-effort, and an unreachable ES
    // costs a connect timeout — doing it first would delay node liveness by that
    // timeout and can flap a healthy node to `offline` (NFR 7.3).
    await applyHeartbeat(node, body.status, body.containers as ContainerStat[], body.agentVersion, body.host, body.processes)
    await writeNodeMetrics(node, body.metrics).catch((err) =>
      req.log.warn({ err: (err as Error).message, nodeId: node.id }, 'node metric write dropped'),
    )
    // PLAN_7 T1: collector health rides the heartbeat, best-effort like the metrics —
    // a failure to record how the data plane is doing must not fail the heartbeat
    if (body.collectors) {
      await recordCollectorReport(node, body.collectors).catch((err) =>
        req.log.warn({ err: (err as Error).message, nodeId: node.id }, 'collector report dropped'),
      )
    }
    return { ok: true }
  })

  /**
   * PLAN_7 T1 — desired state for this host's data plane, rendered. The agent polls it
   * on every heartbeat and acts only when `hash` differs from what it last applied, so
   * a steady-state fleet costs one cheap read per node per interval.
   */
  app.get('/infra/agent/telemetry-config', async (req) => {
    const node = await authAgent(req)
    // DATADOG_IMPLT_2 A2 — `?capabilities=pipeline.logs` is the agent describing its own
    // build on this request; absent (an older agent) falls back to the stored heartbeat
    const raw = (req.query as { capabilities?: unknown }).capabilities
    const live =
      typeof raw === 'string'
        ? raw
            .split(',')
            .map((c) => c.trim())
            .filter((c) => c && c.length <= 64)
            .slice(0, 32)
        : undefined
    return agentTelemetryConfig(node, live)
  })

  // agent poll: pending commands — drained on read, then marked dispatched (PLAN_2 §3.1)
  app.get('/infra/agent/commands', async (req) => {
    const node = await authAgent(req)
    const commands = await drainCommands(app.redis, node.id)
    await markDispatched(commands.map((c) => ({ id: c.id, action: c.action })))
    return { commands }
  })

  // the agent verifies every envelope signature against this key before executing (§2.2).
  // DATADOG_IMPLT_2 O5: `releasePublicKey` is the deployment-wide key agent release manifests
  // are signed with — a separate key, so a workspace command key alone cannot name a binary.
  app.get('/infra/agent/pubkey', async (req) => {
    const node = await authAgent(req)
    return {
      algorithm: 'ed25519',
      publicKey: await workspacePublicKey(node.workspaceId),
      releasePublicKey: await releasePublicKey().catch((err: Error) => {
        req.log.warn({ err: err.message }, 'release public key unavailable')
        return null
      }),
    }
  })

  /**
   * DATADOG_IMPLT_2 O5 — the probe a downloaded agent binary must pass before it replaces the
   * running one (`ibrahim-agent selftest`). The bearer token proves the state file's token; the
   * signature proves the private key beside it still matches the live credential. A binary that
   * cannot do both would take a working host off the plane.
   */
  app.post('/infra/agent/selftest', async (req) => {
    const node = await authAgent(req)
    const body = agentSelftestSchema.parse(req.body)
    const proof = await verifySelftestProof(node.id, body.ts, body.signature)
    if (!proof.ok) {
      if (proof.reason === 'bad_signature') throw errors.unauthorized('Self-test signature does not match the node credential')
      throw errors.conflict(`selftest_${proof.reason}`, `Self-test refused: ${proof.reason.replace(/_/g, ' ')}`)
    }
    return { ok: true, nodeId: node.id, credentialExpiresAt: isoTimestamp(proof.credential.expiresAt) }
  })

  // agent → plane: outcome of one command. Idempotent — a retried POST is a no-op.
  app.post('/infra/agent/commands/:id/result', async (req) => {
    const node = await authAgent(req)
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_command', 'commandId must be a uuid')
    const body = agentCommandResultSchema.parse(req.body)
    const { duplicate } = await recordCommandResult(app.redis, node.id, id, body)
    return { ok: true, duplicate }
  })

  // agent → plane: live output of a streaming run-script (agent ≥ 2.8.0)
  app.post('/infra/agent/commands/:id/output', async (req) => {
    const node = await authAgent(req)
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_command', 'commandId must be a uuid')
    const body = commandOutputSchema.parse(req.body)
    return { ok: true, ...(await appendCommandOutput(app.redis, node.id, id, body.lines)) }
  })

  // agent → relay: log lines for an in-flight request → SSE subscribers
  app.post('/infra/agent/logs', async (req) => {
    const node = await authAgent(req)
    const body = agentLogsSchema.parse(req.body)
    const meta = await loadLogRequest(app.redis, body.requestId)
    if (!meta || meta.nodeId !== node.id) throw errors.notFound('log request', body.requestId)
    const channel = `node-logs:${body.requestId}`
    for (const line of body.lines) await publishRealtimeEvent(app.redis, channel, { line }, 'log')
    if (body.eof) await publishRealtimeEvent(app.redis, channel, { eof: true }, 'eof')
    return { ok: true }
  })

  // ---- fleet enrollment tokens -------------------------------------------------------
  //
  // A join token is bound to one node row and consumed by the first agent that uses it,
  // which is correct for "add this server" and unusable for a baked image, a Helm
  // DaemonSet across N nodes or an autoscaling group: the host does not exist in the
  // registry until it boots, and every copy needs the same credential. A fleet token
  // mints the node row per registration instead.
  //
  // Admin, not editor: it is strictly more powerful than the node-create it replaces,
  // and it keeps working after the person who made it is gone.

  const serializeFleetToken = (row: typeof infraFleetTokens.$inferSelect) => ({
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    roleTags: row.roleTags,
    environment: row.environment,
    maxUses: row.maxUses,
    uses: row.uses,
    remaining: row.maxUses == null ? null : Math.max(0, row.maxUses - row.uses),
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    // computed rather than stored: an expiry that passed while nobody looked is not a
    // different state from one revoked by hand, and a caller should not have to
    // re-derive both to know whether the token in their image still works
    active: !row.revokedAt && (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()) && (row.maxUses == null || row.uses < row.maxUses),
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  })

  app.get('/infra/fleet-tokens', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(infraFleetTokens)
      .where(eq(infraFleetTokens.workspaceId, req.workspaceId!))
      .orderBy(desc(infraFleetTokens.createdAt))
      .limit(200)
    return { items: rows.map(serializeFleetToken) }
  })

  app.post('/infra/fleet-tokens', { preHandler: admin }, async (req, reply) => {
    const body = createFleetTokenSchema.parse(req.body)
    const fleet = mintFleetToken()
    const expiresAt =
      body.expiresInDays == null ? null : new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString()
    const [row] = await db
      .insert(infraFleetTokens)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        tokenHash: fleet.hash,
        roleTags: body.roleTags,
        environment: body.environment ?? null,
        maxUses: body.maxUses ?? null,
        expiresAt,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('fleet token insert failed')
    await audit(req, 'fleet_token.create', row.id, { name: row.name, maxUses: row.maxUses, expiresAt })
    // returned exactly once, like the join token it generalises
    return reply.status(201).send({ ...serializeFleetToken(row), token: fleet.token })
  })

  // Revoke, never delete: the nodes it enrolled point at this row, and losing it would
  // erase how a host got into the registry — which is the first question asked about an
  // unexpected one.
  app.post('/infra/fleet-tokens/:id/revoke', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .update(infraFleetTokens)
      .set({ revokedAt: new Date().toISOString() })
      .where(and(eq(infraFleetTokens.id, id), eq(infraFleetTokens.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('fleet token', id)
    await audit(req, 'fleet_token.revoke', id, { name: row.name, uses: row.uses })
    return serializeFleetToken(row)
  })

  // ---- node CRUD (§14.1) ------------------------------------------------------------

  app.get('/infra/nodes', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(infraNodes.workspaceId, req.workspaceId!), ...(await listScope(req, 'infra_node', infraNodes.id))]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(infraNodes.createdAt, c.createdAt), and(eq(infraNodes.createdAt, c.createdAt), lt(infraNodes.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(infraNodes)
      .where(and(...conds))
      .orderBy(desc(infraNodes.createdAt), desc(infraNodes.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serialize), nextCursor: page.nextCursor }
  })

  app.post('/infra/nodes', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createNodeSchema.parse(req.body)
    const join = mintJoinToken()
    const [row] = await db
      .insert(infraNodes)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        roleTags: body.roleTags,
        cloud: body.cloud ?? null,
        ssh: body.ssh ?? null,
        joinTokenHash: join.hash,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('node insert failed')
    if (body.sshPrivateKey) await storeSshKey(req.workspaceId!, row.id, body.sshPrivateKey)
    await audit(req, 'node.create', row.id, { name: row.name, roleTags: row.roleTags })
    // joinToken returned exactly once — the agent enrolls with it
    return reply.status(201).send({ ...serialize(row), joinToken: join.token })
  })

  app.get('/infra/nodes/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serialize(await loadNode(req.workspaceId!, id))
  })

  app.patch('/infra/nodes/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchNodeSchema.parse(req.body)
    const existing = await loadNode(req.workspaceId!, id)
    const patch: Partial<typeof infraNodes.$inferInsert> = {}
    if (body.name !== undefined) patch.name = body.name
    if (body.roleTags !== undefined) patch.roleTags = body.roleTags
    if (body.cloud !== undefined) patch.cloud = body.cloud
    if (body.ssh !== undefined) patch.ssh = body.ssh
    let row = existing
    if (Object.keys(patch).length > 0) {
      const [updated] = await db
        .update(infraNodes)
        .set(patch)
        .where(and(eq(infraNodes.id, id), eq(infraNodes.workspaceId, req.workspaceId!)))
        .returning()
      row = updated ?? existing
    }
    if (body.sshPrivateKey) await storeSshKey(req.workspaceId!, id, body.sshPrivateKey)
    await audit(req, 'node.update', id, { fields: Object.keys(body) })
    return serialize(row)
  })

  // P1: revoke the node's client credential. The socket auth fails immediately, so the
  // agent must re-enrol with the returned join token — use this when a host is suspected
  // compromised, not for routine rotation (that is agent-initiated, above).
  app.post('/infra/nodes/:id/rotate-cert', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    const revoked = await revokeNodeCredentials(id)
    const join = mintJoinToken()
    await db
      .update(infraNodes)
      .set({ joinTokenHash: join.hash, agentTokenHash: null })
      .where(and(eq(infraNodes.id, id), eq(infraNodes.workspaceId, req.workspaceId!)))
    // P1: the old agent token is dead — evict it from every ingest token cache
    await publishTokenRevocation({ nodeId: id })
    await audit(req, 'node.rotate_cert', id, { revoked })
    return { revoked, joinToken: join.token }
  })

  app.get('/infra/nodes/:id/credential', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    const credential = await activeCredential(id)
    return {
      credential: credential ? serializeCredential(credential) : null,
      connected: await isAgentConnected(app.redis, id),
    }
  })

  // rotate: mint a fresh one-time join token (re-enroll a wiped agent)
  app.post('/infra/nodes/:id/rotate-join-token', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    const join = mintJoinToken()
    await db
      .update(infraNodes)
      .set({ joinTokenHash: join.hash, joinTokenExpiresAt: null, agentTokenHash: null })
      .where(and(eq(infraNodes.id, id), eq(infraNodes.workspaceId, req.workspaceId!)))
    // P1: the old agent token is dead — evict it from every ingest token cache
    await publishTokenRevocation({ nodeId: id })
    await audit(req, 'node.rotate_join_token', id)
    return { joinToken: join.token }
  })

  app.delete('/infra/nodes/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    await vault.removeAll('node', id)
    await db.delete(infraNodes).where(and(eq(infraNodes.id, id), eq(infraNodes.workspaceId, req.workspaceId!)))
    await publishTokenRevocation({ nodeId: id })
    await audit(req, 'node.delete', id, { name: node.name })
    return reply.status(204).send()
  })

  // ---- metrics / containers (§14.1) -------------------------------------------------

  app.get('/infra/nodes/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = metricsQuerySchema.parse(req.query)
    await loadNode(req.workspaceId!, id)
    const { points, step } = await getNodeMetricSeries(req.workspaceId!, id, query.metric, query.range, query.step)
    return { metric: query.metric, range: query.range, step, points }
  })

  /**
   * What is running on this host and what the host has to run it with. The capacity
   * half rides along on purpose: a container using 1200 MB is a fact, and whether that
   * is comfortable is only answerable next to the machine's total.
   */
  app.get('/infra/nodes/:id/containers', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadNode(req.workspaceId!, id)
    const items = (Array.isArray(row.containers) ? row.containers : []) as ContainerStat[]
    return {
      items,
      reportedAt: row.lastSeenAt,
      host: (row.host as HostReport | null) ?? null,
      processes: (row.processes as ProcessStat[] | null) ?? null,
      // stale is the report's own property: a node that stopped heartbeating keeps its
      // last container list forever, and rendering it as current would be a lie
      stale: effectiveStatus(row) === 'offline',
    }
  })

  // SSE: server queues a log-stream command to the agent, relays what it pushes back
  app.get('/infra/nodes/:id/logs', { preHandler: read }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const query = logsQuerySchema.parse(req.query)
    const node = await loadNode(req.workspaceId!, id)
    if (effectiveStatus(node) === 'offline') throw errors.conflict('node_offline', 'Node agent is offline')
    const requestId = newId()
    await storeLogRequest(app.redis, requestId, { nodeId: id, workspaceId: req.workspaceId!, userId: req.auth!.userId })
    // log streaming now rides the v2 envelope like any other command — signed, persisted,
    // and audited. The wire form keeps the v1 top-level `type: 'logs'` fields (commands.ts).
    await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'logs',
      params: { requestId, container: query.container, unit: query.unit },
      actor: { type: 'user', id: req.auth!.userId },
      ip: req.ip,
    })
    await openStream(app, req, reply, `node-logs:${requestId}`)
  })

  // ---- commands (PLAN_2 P0) -----------------------------------------------------------

  /**
   * Issue a command. Editor+ for ordinary actions; dual-control actions additionally
   * need `approvedBy` naming a second admin (enforced in command-service). The allowlist
   * is checked server-side before anything is persisted or queued — a rejected command
   * never reaches Redis.
   */
  app.post('/infra/nodes/:id/commands', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = commandRequestSchema.parse(req.body)
    const node = await loadNode(req.workspaceId!, id)
    if (!node.agentTokenHash) throw errors.conflict('node_not_enrolled', 'Node has no enrolled agent')
    if (effectiveStatus(node) === 'offline') throw errors.conflict('node_offline', 'Node agent is offline')
    if (body.approvedBy) {
      const approverRole = await getMemberRole(req.workspaceId!, body.approvedBy)
      if (approverRole !== 'admin' && approverRole !== 'owner') {
        throw errors.badRequest('approver_not_admin', 'The second approver must be an admin or owner')
      }
    }
    const { row } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: body.action,
      params: body.params,
      actor: { type: 'user', id: req.auth!.userId },
      approvedBy: body.approvedBy ?? null,
      timeoutMs: body.timeoutMs,
      ip: req.ip,
    })
    return reply.status(201).send(await loadCommand(req.workspaceId!, row.id))
  })

  app.get('/infra/nodes/:id/commands', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = commandListQuerySchema.parse(req.query)
    await loadNode(req.workspaceId!, id)
    return { items: await listNodeCommands(req.workspaceId!, id, query.limit) }
  })

  app.get('/infra/commands/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_command', 'commandId must be a uuid')
    return loadCommand(req.workspaceId!, id)
  })

  // live command status: pending → dispatched → ok/failed/rejected/timeout
  app.get('/infra/nodes/:id/commands/stream', { preHandler: read }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    await openStream(app, req, reply, commandChannel(id))
  })

  // ---- per-node command policy (PLAN_2 §2.4) — Admin+ ---------------------------------

  app.get('/infra/nodes/:id/policy', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    return getNodePolicy(req.workspaceId!, id)
  })

  app.put('/infra/nodes/:id/policy', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    const body = nodePolicySchema.parse(req.body ?? {})
    await loadNode(req.workspaceId!, id)
    const policy = await putNodePolicy(req.workspaceId!, id, body)
    await audit(req, 'node.policy_update', id, {
      allowedActions: policy.allowedActions,
      allowedServices: policy.allowedServices,
      allowedPaths: policy.allowedPaths,
      requiresApproval: policy.requiresApproval,
    })
    return policy
  })

  // ---- host security (docs/BARE_HOST.md H1) -----------------------------------------------
  registerHostRoutes(app, { read, admin })
  // ---- web hosting (docs/BARE_HOST.md W1 + W2) ---------------------------------------------
  registerWebRoutes(app, { read, write, admin })
  registerProcessRoutes(app, { read, write, admin })
  // ---- one-click databases (agent-go/database.go) -----------------------------------------
  registerDatabaseRoutes(app, { read, write, admin }, authAgent)
  // ---- backups to the customer's own storage (docs/BARE_HOST.md BK) ----------------------
  registerBackupRoutes(app, { read, write, admin }, authAgent)

  // ---- agent upgrades (DATADOG_IMPLT_2 O5) ------------------------------------------------
  //
  // Reads are viewer-level: which version every host runs is inventory. Starting, pausing,
  // resuming and cancelling a rollout are admin-only and audited — an upgrade replaces the
  // binary that executes every other command on the host.

  app.get('/infra/agent-releases', { preHandler: read }, async (req) => {
    // an unreachable bucket is reported beside the fleet, not as a 500 that hides the fleet too
    const [releases, fleet] = await Promise.all([
      listAgentReleases().then(
        (items) => ({ items, storageError: null as string | null }),
        (err: Error) => ({ items: [], storageError: err.message }),
      ),
      fleetUpgradeView(req.workspaceId!),
    ])
    return {
      items: releases.items,
      storageError: releases.storageError,
      fleet,
      minUpgradableVersion: config.AGENT_UPGRADE_MIN_VERSION,
      storageConfigured: storageConfigured(),
    }
  })

  app.get('/infra/agent-rollouts', { preHandler: read }, async (req) => {
    return { items: await listRollouts(req.workspaceId!) }
  })

  app.get('/infra/agent-rollouts/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_rollout', 'rollout id must be a uuid')
    return loadRolloutDetail(req.workspaceId!, id)
  })

  app.post('/infra/agent-rollouts', { preHandler: admin, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createAgentRolloutSchema.parse(req.body)
    const release = await loadVerifiedRelease(body.targetVersion)
    const result = await createRollout({
      ...body,
      redis: app.redis,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      ip: req.ip,
      release,
    })
    return reply.status(201).send(result)
  })

  app.post('/infra/agent-rollouts/:id/pause', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_rollout', 'rollout id must be a uuid')
    return pauseRollout(req.workspaceId!, id, req.auth!.userId, req.ip)
  })

  app.post('/infra/agent-rollouts/:id/resume', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_rollout', 'rollout id must be a uuid')
    const body = resumeAgentRolloutSchema.parse(req.body ?? {})
    return resumeRollout(app.redis, req.workspaceId!, id, req.auth!.userId, body, req.ip)
  })

  app.post('/infra/agent-rollouts/:id/cancel', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    if (!UUID_RE.test(id)) throw errors.badRequest('invalid_rollout', 'rollout id must be a uuid')
    return cancelRollout(req.workspaceId!, id, req.auth!.userId, req.ip)
  })

  // ---- file browser (PLAN_2 P6) --------------------------------------------------------
  //
  // Every route here becomes a signed, allowlisted `file-*` command. The path is
  // checked twice — server-side against `infra_node_policy` inside issueCommand,
  // and again host-side against IBRAHIM_ALLOWED_PATHS — so neither a compromised
  // plane nor a mis-set policy is sufficient on its own.

  const fileArgs = (req: FastifyRequest, nodeId: string) => ({
    redis: app.redis,
    workspaceId: req.workspaceId!,
    nodeId,
    actor: { type: 'user' as const, id: req.auth!.userId },
    ip: req.ip,
  })

  const requireOnlineAgent = async (workspaceId: string, id: string): Promise<InfraNodeRow> => {
    const node = await loadNode(workspaceId, id)
    if (!node.agentTokenHash) throw errors.conflict('node_not_enrolled', 'Node has no enrolled agent')
    if (effectiveStatus(node) === 'offline') throw errors.conflict('node_offline', 'Node agent is offline')
    return node
  }

  app.get('/infra/nodes/:id/files', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = filePathQuerySchema.parse(req.query)
    await requireOnlineAgent(req.workspaceId!, id)
    return listFiles(fileArgs(req, id), query.path)
  })

  app.get('/infra/nodes/:id/files/content', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = fileReadQuerySchema.parse(req.query)
    await requireOnlineAgent(req.workspaceId!, id)
    return readFile(fileArgs(req, id), query.path, query.maxBytes ?? config.INFRA_FILE_INLINE_MAX_BYTES)
  })

  /**
   * The route body limit is raised past Fastify's 1 MiB default on purpose: the
   * payload is base64, so a write at exactly `INFRA_FILE_INLINE_MAX_BYTES` arrives
   * 4/3 larger and would be refused by the transport before the service-level cap
   * could report *why*. A 413 with no reason is a worse answer than a 400 with one.
   */
  const fileWriteBodyLimit = Math.ceil((config.INFRA_FILE_INLINE_MAX_BYTES * 4) / 3) + 8192

  app.post('/infra/nodes/:id/files', { preHandler: write, bodyLimit: fileWriteBodyLimit }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = fileWriteSchema.parse(req.body)
    await requireOnlineAgent(req.workspaceId!, id)
    const result = await writeFile(fileArgs(req, id), body.path, body.contentBase64, body.mode)
    await audit(req, 'node.file_write', id, { path: body.path, commandId: result.commandId })
    return reply.status(201).send(result)
  })

  app.delete('/infra/nodes/:id/files', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const query = filePathQuerySchema.parse(req.query)
    await requireOnlineAgent(req.workspaceId!, id)
    const result = await deleteFile(fileArgs(req, id), query.path)
    await audit(req, 'node.file_delete', id, { path: query.path, commandId: result.commandId })
    return result
  })

  // ---- chunked transfers (PLAN_2 P6) ----------------------------------------------------
  //
  // Bulk bytes never traverse the control plane: browser ⇄ object storage over
  // presigned URLs, and the host is handed one of the same URLs by a signed command.

  app.get('/infra/nodes/:id/transfers', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = transferListQuerySchema.parse(req.query)
    await loadNode(req.workspaceId!, id)
    const rows = await listTransfers(req.workspaceId!, id, query.limit)
    const refreshed = await Promise.all(rows.map((row) => refreshTransfer(row)))
    return { items: refreshed.map(serializeTransfer), storageConfigured: storageConfigured() }
  })

  app.post('/infra/nodes/:id/transfers', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = startTransferSchema.parse(req.body)
    await requireOnlineAgent(req.workspaceId!, id)

    if (body.direction === 'download') {
      const { transfer, downloadUrl } = await startDownload({
        redis: app.redis,
        workspaceId: req.workspaceId!,
        nodeId: id,
        path: body.path,
        userId: req.auth!.userId,
        actor: { type: 'user', id: req.auth!.userId },
        ip: req.ip,
      })
      await audit(req, 'node.file_download', id, { path: body.path, transferId: transfer.id })
      return reply.status(201).send({ transfer: serializeTransfer(transfer), downloadUrl })
    }

    const { transfer, parts } = await startUpload({
      workspaceId: req.workspaceId!,
      nodeId: id,
      path: body.path,
      sizeBytes: body.sizeBytes,
      userId: req.auth!.userId,
    })
    await audit(req, 'node.file_upload_start', id, { path: body.path, transferId: transfer.id, sizeBytes: body.sizeBytes })
    return reply.status(201).send({ transfer: serializeTransfer(transfer), parts })
  })

  app.get('/infra/transfers/:transferId', { preHandler: read }, async (req) => {
    const { transferId } = req.params as { transferId: string }
    return serializeTransfer(await refreshTransfer(await loadTransfer(req.workspaceId!, transferId)))
  })

  /** Resume: re-sign the parts whose PUT never landed. The completed ones are untouched. */
  app.post('/infra/transfers/:transferId/parts/resign', { preHandler: write }, async (req) => {
    const { transferId } = req.params as { transferId: string }
    const body = resignPartsSchema.parse(req.body)
    const transfer = await loadTransfer(req.workspaceId!, transferId)
    return { parts: await resignParts(transfer, body.partNumbers) }
  })

  app.post('/infra/transfers/:transferId/parts', { preHandler: write }, async (req) => {
    const { transferId } = req.params as { transferId: string }
    const body = recordPartSchema.parse(req.body)
    const transfer = await loadTransfer(req.workspaceId!, transferId)
    if (transfer.status !== 'pending') {
      throw errors.conflict('transfer_not_pending', `transfer is ${transfer.status}`)
    }
    return serializeTransfer(await recordPart(transfer, body.partNumber, body.etag))
  })

  app.post('/infra/transfers/:transferId/complete', { preHandler: write }, async (req) => {
    const { transferId } = req.params as { transferId: string }
    const body = completeTransferSchema.parse(req.body ?? {})
    const transfer = await loadTransfer(req.workspaceId!, transferId)
    if (transfer.direction !== 'upload') throw errors.badRequest('not_an_upload', 'only uploads are completed')
    await requireOnlineAgent(req.workspaceId!, transfer.nodeId)
    const completed = await completeUpload({
      redis: app.redis,
      transfer,
      actor: { type: 'user', id: req.auth!.userId },
      sha256: body.sha256,
      mode: body.mode,
      ip: req.ip,
    })
    await audit(req, 'node.file_upload_complete', transfer.nodeId, {
      path: transfer.path,
      transferId,
      commandId: completed.commandId,
    })
    return serializeTransfer(completed)
  })

  app.delete('/infra/transfers/:transferId', { preHandler: write }, async (req) => {
    const { transferId } = req.params as { transferId: string }
    const transfer = await loadTransfer(req.workspaceId!, transferId)
    return serializeTransfer(await abortTransfer(transfer))
  })

  // ---- terminal (§14.1 task 2 + PLAN_2 P6 agent bridge) — Admin+ ----------------------

  app.post('/infra/nodes/:id/terminal', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = terminalBodySchema.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)

    // `auto` prefers the agent pty: no inbound SSH, no private key on the plane.
    // It falls back rather than failing, so a host that predates the agent still opens.
    const agentAvailable = Boolean(node.agentTokenHash) && (await isAgentConnected(app.redis, id))
    const mode: TerminalMode = body.mode === 'auto' ? (agentAvailable ? 'agent' : 'ssh') : body.mode

    if (mode === 'agent') {
      if (!node.agentTokenHash) throw errors.conflict('node_not_enrolled', 'Node has no enrolled agent')
      if (effectiveStatus(node) === 'offline') throw errors.conflict('node_offline', 'Node agent is offline')
      // fail here rather than at the socket: an operator asking for a shell on a node
      // that has not opted in should get the reason, not a WS close code
      const policy = await getNodePolicy(req.workspaceId!, id)
      if (!policy.allowedActions.includes(TERMINAL_ACTION)) {
        throw errors.forbidden('Agent terminal is not allowed on this node — add "terminal-open" to its policy')
      }
    } else {
      if (!node.ssh) throw errors.badRequest('node_no_ssh', 'Node has no ssh config')
      if (!(await vault.get('node', id, 'ssh_private_key'))) {
        throw errors.badRequest('node_no_ssh_key', 'Node has no ssh key configured')
      }
    }

    const sessionId = newId()
    const channel = `node-terminal:${sessionId}`
    await storeTerminalSession(app, sessionId, {
      nodeId: id,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      record: body.record,
      mode,
      cols: body.cols,
      rows: body.rows,
    })
    const ticket = app.realtime.createTicket(req.auth!.userId, [channel], config.INFRA_TERMINAL_TTL_SECONDS)
    await audit(req, 'node.terminal_open', id, { sessionId, record: body.record, mode })
    return reply.status(201).send({
      sessionId,
      mode,
      sessionToken: ticket.token,
      wsUrl: terminalWsUrl(sessionId, ticket.token),
      expiresAt: ticket.expiresAt,
    })
  })

  // ---- kubernetes read views (§14.1 task 3) ------------------------------------------

  const requireK8sTarget = (req: FastifyRequest): string => {
    const { targetId } = req.params as { targetId: string }
    if (!UUID_RE.test(targetId)) throw errors.badRequest('invalid_target', 'targetId must be a uuid')
    return targetId
  }

  app.get('/infra/k8s/:targetId/namespaces', { preHandler: read }, async (req) => {
    return { items: await listNamespaces(req.workspaceId!, requireK8sTarget(req)) }
  })

  app.get('/infra/k8s/:targetId/pods', { preHandler: read }, async (req) => {
    const { namespace } = k8sNamespaceQuerySchema.parse(req.query)
    return { items: await listPods(req.workspaceId!, requireK8sTarget(req), namespace ?? 'default') }
  })

  app.get('/infra/k8s/:targetId/deployments', { preHandler: read }, async (req) => {
    const { namespace } = k8sNamespaceQuerySchema.parse(req.query)
    return { items: await listDeployments(req.workspaceId!, requireK8sTarget(req), namespace ?? 'default') }
  })

  app.get('/infra/k8s/:targetId/events', { preHandler: read }, async (req) => {
    const { namespace } = k8sNamespaceQuerySchema.parse(req.query)
    return { items: await listEvents(req.workspaceId!, requireK8sTarget(req), namespace ?? 'default') }
  })

  // ---- cost (§14.1 task 4) -----------------------------------------------------------

  app.get('/infra/cost', { preHandler: read }, async (req) => {
    const query = costQuerySchema.parse(req.query)
    return estimateCost(req.workspaceId!, query.range)
  })
}
