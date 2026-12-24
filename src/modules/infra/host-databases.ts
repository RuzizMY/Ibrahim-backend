import { randomInt } from 'node:crypto'
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { hostDatabases, infraCommandResults, infraCommands } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { awaitCommandResult, getNodePolicy, issueCommand, putNodePolicy } from './command-service.js'
import { DATABASE_ACTIONS, DATABASE_ENGINE_IDS, DATABASE_ENGINES, DATABASE_NAME_RE, type CommandAction, type DatabaseEngine } from './protocol.js'
import { versionAtLeast } from './releases.js'
import type { ContainerStat, HostReport } from './schemas.js'
import { effectiveStatus, loadNode, type InfraNodeRow } from './service.js'

/**
 * One-click databases on a Fleet Agent host (agent-go/database.go).
 *
 * Somebody picks an engine and a name; everything else has a default. The plane makes the
 * password, keeps it in the vault, and sends the agent a TYPED request — engine, version,
 * name, port, who may reach it, a memory cap. The agent owns the image and how it is run,
 * and asks for the password itself (`POST /infra/agent/databases/:id/credentials`), which
 * is answered only for the node that owns the row and only while its create is pending —
 * so the password is in no command row and no log.
 *
 * A create can outlast a request (the Elasticsearch image is over a gigabyte): the route
 * waits a short while, then answers `creating` with the command id on the row, and every
 * later read settles it from the command's result. Whether a database is running NOW is
 * read from the node's heartbeat, never from the row.
 *
 * `local` publishes the port on 127.0.0.1 of the host; `public` on every interface, which
 * Docker does past UFW — so public is an admin's choice and the UI says what it means.
 * Deleting removes the container AND its data: stopping is what keeps it.
 */

export const DATABASE_MIN_VERSION = '2.15.0'
const CREATE_TIMEOUT_MS = 600_000
/** how long a create holds the request before answering `creating` */
const CREATE_WAIT_SECONDS = 20
const CONTROL_WAIT_SECONDS = 90

interface EngineMeta {
  label: string
  blurb: string
  port: number
  secondaryPort?: number
  /** the account the generated password belongs to */
  username: (name: string) => string
  /** engines with no database to name (Redis, Elasticsearch) say so */
  hasDatabase: boolean
  minMemoryMb?: number
  defaultMemoryMb?: number
}

export const ENGINE_META: Record<DatabaseEngine, EngineMeta> = {
  postgres: { label: 'PostgreSQL', blurb: 'Relational database. The usual choice for an application.', port: 5432, username: () => 'postgres', hasDatabase: true },
  mysql: { label: 'MySQL', blurb: 'Relational database, common with PHP and WordPress.', port: 3306, username: () => 'app', hasDatabase: true },
  mariadb: { label: 'MariaDB', blurb: 'MySQL-compatible relational database.', port: 3306, username: () => 'app', hasDatabase: true },
  mongodb: { label: 'MongoDB', blurb: 'Document database.', port: 27017, username: () => 'root', hasDatabase: false },
  redis: { label: 'Redis', blurb: 'In-memory key-value store for caches, queues and sessions.', port: 6379, username: () => 'default', hasDatabase: false },
  elasticsearch: {
    label: 'Elasticsearch',
    blurb: 'Search and log analytics. One node, password on. Needs at least 1 GB of memory.',
    port: 9200,
    username: () => 'elastic',
    hasDatabase: false,
    minMemoryMb: 1024,
    defaultMemoryMb: 2048,
  },
  clickhouse: {
    label: 'ClickHouse',
    blurb: 'Column store for analytics over large tables. HTTP and native ports.',
    port: 8123,
    secondaryPort: 9000,
    username: () => 'app',
    hasDatabase: true,
  },
}

const createSchema = z
  .object({
    name: z.string().regex(DATABASE_NAME_RE, 'lowercase letters, digits and -, starting with a letter, up to 28'),
    engine: z.enum(DATABASE_ENGINE_IDS),
    version: z.string().max(16).optional(),
    port: z.number().int().min(1024).max(65535).optional(),
    secondaryPort: z.number().int().min(1024).max(65535).optional(),
    access: z.enum(['local', 'public']).default('local'),
    memoryMb: z.number().int().min(128).max(1_048_576).optional(),
  })
  .strict()

type Row = typeof hostDatabases.$inferSelect
type Req = FastifyRequest

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
/** letters and digits only: safe in a URL, an env file and a shell without quoting */
export const generatePassword = (length = 32): string => Array.from({ length }, () => ALNUM[randomInt(ALNUM.length)]).join('')

const databaseName = (name: string) => name.replace(/-/g, '_')

// ---- what this node can do ---------------------------------------------------------------

export interface DatabaseSupport {
  supported: boolean
  /** not_enrolled · offline · agent_too_old · not_enabled · docker_missing · policy */
  block: { code: string; message: string; missingActions?: string[] } | null
  docker: { ok: boolean; version: string | null } | null
}

export function databaseSupport(node: InfraNodeRow, allowedActions: readonly string[]): DatabaseSupport {
  const host = (node.host ?? null) as HostReport | null
  const caps = host?.capabilities ?? []
  const docker = host?.docker ? { ok: host.docker.ok, version: host.docker.version ?? null } : null
  const missing = DATABASE_ACTIONS.filter((a) => !allowedActions.includes(a))
  let block: DatabaseSupport['block'] = null
  if (!node.agentTokenHash) block = { code: 'not_enrolled', message: 'No agent is enrolled on this node.' }
  else if (effectiveStatus(node) === 'offline') block = { code: 'offline', message: 'The agent is offline.' }
  else if (!versionAtLeast(node.agentVersion, DATABASE_MIN_VERSION))
    block = {
      code: 'agent_too_old',
      message: `The agent is ${node.agentVersion ?? 'unknown'}; databases need ${DATABASE_MIN_VERSION} or later. Update it from Servers → Updates.`,
    }
  else if (!caps.includes('host.database'))
    block = {
      code: 'not_enabled',
      message:
        'The host owner has not allowed databases. Re-run the install command on the host with --allow-database (keep any other --allow-* flags it already had).',
    }
  else if (!docker?.ok)
    block = {
      code: 'docker_missing',
      message: docker
        ? `Docker is not running on this host${host?.docker?.error ? ` (${host.docker.error})` : ''}. Databases run as Docker containers.`
        : 'This host has not reported Docker. Databases run as Docker containers — install Docker on the host first.',
    }
  else if (missing.length)
    block = { code: 'policy', message: `This node’s command policy does not allow ${missing.join(', ')}.`, missingActions: [...missing] }
  return { supported: !block, block, docker }
}

async function requireSupport(workspaceId: string, node: InfraNodeRow): Promise<void> {
  const policy = await getNodePolicy(workspaceId, node.id)
  const s = databaseSupport(node, policy.allowedActions)
  if (s.block) throw errors.conflict(s.block.code, s.block.message)
}

// ---- serialization -----------------------------------------------------------------------

const containerName = (name: string) => `ibr-db-${name}`

/**
 * What to show. The row says what was asked for and how the last command ended; the
 * heartbeat says what the container is doing now, so that wins once a create has settled.
 */
function liveState(row: Row, node: InfraNodeRow): { state: string; stale: boolean } {
  if (row.status === 'creating' || row.status === 'failed') return { state: row.status, stale: false }
  const offline = effectiveStatus(node) === 'offline'
  const containers = (Array.isArray(node.containers) ? node.containers : []) as ContainerStat[]
  const c = containers.find((x) => x?.name === containerName(row.name) || x?.name === `/${containerName(row.name)}`)
  if (c) {
    const running = String(c.status ?? '').toLowerCase().startsWith('running')
    const state = !running ? 'stopped' : c.health === 'unhealthy' ? 'unhealthy' : c.health === 'starting' ? 'starting' : 'running'
    return { state, stale: offline }
  }
  if (offline) return { state: 'unknown', stale: true }
  // the heartbeat that would list it may not have arrived yet
  const fresh = Date.now() - Date.parse(row.updatedAt) < 90_000
  return { state: fresh ? row.status : 'missing', stale: false }
}

function serialize(row: Row, node: InfraNodeRow) {
  const meta = ENGINE_META[row.engine as DatabaseEngine]
  const live = liveState(row, node)
  return {
    id: row.id,
    nodeId: row.nodeId,
    name: row.name,
    engine: row.engine,
    engineLabel: meta?.label ?? row.engine,
    version: row.version,
    port: row.port,
    secondaryPort: row.secondaryPort,
    access: row.access,
    memoryMb: row.memoryMb,
    username: row.username,
    database: meta?.hasDatabase ? row.database : null,
    container: containerName(row.name),
    /** creating · running · starting · unhealthy · stopped · failed · missing · unknown */
    state: live.state,
    /** the node stopped heartbeating: `state` is the last thing it said */
    stale: live.stale,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Connection strings, per engine. `host` is where the caller says the client runs. */
export function connectionUrls(row: Pick<Row, 'engine' | 'name' | 'port' | 'secondaryPort' | 'username' | 'database'>, password: string, host: string, internal: boolean) {
  const meta = ENGINE_META[row.engine as DatabaseEngine]
  const u = encodeURIComponent(row.username)
  const p = encodeURIComponent(password)
  const port = internal ? meta.port : row.port
  const second = internal ? meta.secondaryPort : row.secondaryPort
  switch (row.engine as DatabaseEngine) {
    case 'postgres':
      return [{ label: 'PostgreSQL', url: `postgresql://${u}:${p}@${host}:${port}/${row.database}` }]
    case 'mysql':
    case 'mariadb':
      return [{ label: meta.label, url: `mysql://${u}:${p}@${host}:${port}/${row.database}` }]
    case 'mongodb':
      return [{ label: 'MongoDB', url: `mongodb://${u}:${p}@${host}:${port}/?authSource=admin` }]
    case 'redis':
      return [{ label: 'Redis', url: `redis://${u}:${p}@${host}:${port}/0` }]
    case 'elasticsearch':
      return [{ label: 'Elasticsearch (HTTP)', url: `http://${u}:${p}@${host}:${port}` }]
    case 'clickhouse':
      return [
        { label: 'ClickHouse (HTTP)', url: `http://${u}:${p}@${host}:${port}/?database=${row.database}` },
        { label: 'ClickHouse (native)', url: `clickhouse://${u}:${p}@${host}:${second}/${row.database}` },
      ]
  }
}

async function loadDatabase(workspaceId: string, nodeId: string, dbId: string): Promise<Row> {
  if (!z.string().uuid().safeParse(dbId).success) throw errors.notFound('database', dbId)
  const [row] = await db
    .select()
    .from(hostDatabases)
    .where(and(eq(hostDatabases.id, dbId), eq(hostDatabases.nodeId, nodeId), eq(hostDatabases.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('database', dbId)
  return row
}

// ---- settling a create -------------------------------------------------------------------

interface AgentAnswer {
  state?: string
  health?: string
  detail?: string[]
  log?: string[]
}

const parseAnswer = (stdout: string | null | undefined): AgentAnswer => {
  try {
    return JSON.parse(stdout ?? '') as AgentAnswer
  } catch {
    return {} // a refusal has no JSON
  }
}

function failureText(stderr: string | null | undefined, answer: AgentAnswer, fallback: string): string {
  const why = (stderr ?? '').trim() || fallback
  return answer.log?.length ? `${why}\n${answer.log.slice(-15).join('\n')}` : why
}

/**
 * Read the create command and move the row on if it has ended. The sweep marks a command
 * `timeout` a minute after issue while a long pull is still running, and the result that
 * arrives later overwrites that — so only the RESULT row, or the command's own time budget
 * running out, ends a create.
 */
async function settleCreate(row: Row): Promise<Row> {
  if (row.status !== 'creating' || !row.commandId) return row
  const [found] = await db
    .select({ cmd: infraCommands, res: infraCommandResults })
    .from(infraCommands)
    .leftJoin(infraCommandResults, eq(infraCommandResults.commandId, infraCommands.id))
    .where(eq(infraCommands.id, row.commandId))
    .limit(1)
  let patch: { status: string; lastError: string | null } | null = null
  if (found?.res) {
    const answer = parseAnswer(found.res.stdout)
    patch =
      found.res.status === 'ok'
        ? { status: 'running', lastError: null }
        : { status: 'failed', lastError: failureText(found.res.stderr, answer, `The agent answered ${found.res.status}.`) }
  } else if (!found || found.cmd.status === 'cancelled') {
    patch = { status: 'failed', lastError: 'The create command was cancelled before the host ran it.' }
  } else if (Date.now() > Date.parse(found.cmd.issuedAt) + found.cmd.timeoutMs + 60_000) {
    patch = { status: 'failed', lastError: 'The host never answered. Check that the agent is online, then try again.' }
  }
  if (!patch) return row
  const [updated] = await db
    .update(hostDatabases)
    .set({ ...patch, commandId: null, updatedAt: new Date().toISOString() })
    // only the read that finds it still creating writes, so two polls cannot both settle it
    .where(and(eq(hostDatabases.id, row.id), eq(hostDatabases.status, 'creating')))
    .returning()
  return updated ?? row
}

// ---- routes ------------------------------------------------------------------------------

export function registerDatabaseRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
  authAgent: (req: FastifyRequest) => Promise<InfraNodeRow>,
): void {
  const audit = (req: Req, action: string, nodeId: string, metadata: Record<string, unknown>) =>
    writeAudit({ workspaceId: req.workspaceId!, actorId: req.auth!.userId, action, resourceType: 'node', resourceId: nodeId, metadata, ip: req.ip })

  const isAdmin = (req: Req) => req.memberRole === 'admin' || req.memberRole === 'owner'

  async function control(req: Req, row: Row, op: 'start' | 'stop' | 'restart' | 'remove' | 'logs', tail?: number) {
    const { row: cmd } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: row.nodeId,
      action: 'host-database-control',
      params: { id: row.id, name: row.name, op, ...(tail ? { tail } : {}) },
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: CONTROL_WAIT_SECONDS * 1000,
      ip: req.ip,
      fromHostRoute: true,
    })
    const res = await awaitCommandResult(cmd.id, CONTROL_WAIT_SECONDS + 5)
    return { res, answer: parseAnswer(res.stdout) }
  }

  /** Send the create and wait a short while; a slow one is settled by later reads. */
  async function sendCreate(req: Req, row: Row): Promise<Row> {
    const { row: cmd } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: row.nodeId,
      action: 'host-database',
      params: {
        id: row.id,
        name: row.name,
        engine: row.engine,
        version: row.version,
        port: row.port,
        ...(row.secondaryPort ? { secondaryPort: row.secondaryPort } : {}),
        access: row.access,
        ...(row.memoryMb ? { memoryMb: row.memoryMb } : {}),
      },
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: CREATE_TIMEOUT_MS,
      ip: req.ip,
      fromHostRoute: true,
    })
    const [marked] = await db
      .update(hostDatabases)
      .set({ status: 'creating', lastError: null, commandId: cmd.id, updatedAt: new Date().toISOString() })
      .where(eq(hostDatabases.id, row.id))
      .returning()
    await awaitCommandResult(cmd.id, CREATE_WAIT_SECONDS)
    return settleCreate(marked!)
  }

  /** Support, the catalog to pick from, and this node's databases. */
  app.get('/infra/nodes/:id/databases', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    const policy = await getNodePolicy(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(hostDatabases)
      .where(and(eq(hostDatabases.nodeId, id), eq(hostDatabases.workspaceId, req.workspaceId!)))
      .orderBy(hostDatabases.name)
    const settled = await Promise.all(rows.map(settleCreate))
    const host = (node.host ?? null) as HostReport | null
    return {
      support: databaseSupport(node, policy.allowedActions),
      host: { memTotalMb: host?.memTotalMb ?? null, publicAddress: node.publicAddress ?? null },
      engines: DATABASE_ENGINE_IDS.map((engine) => {
        const m = ENGINE_META[engine]
        return {
          id: engine,
          label: m.label,
          blurb: m.blurb,
          versions: [...DATABASE_ENGINES[engine]],
          defaultPort: m.port,
          secondaryPort: m.secondaryPort ?? null,
          minMemoryMb: m.minMemoryMb ?? null,
          defaultMemoryMb: m.defaultMemoryMb ?? null,
        }
      }),
      items: settled.map((r) => serialize(r, node)),
    }
  })

  /**
   * Add the two database actions to this node's command policy — the one gate an admin
   * can open from here. The host owner's --allow-database is theirs and stays theirs.
   */
  app.post('/infra/nodes/:id/databases/enable', { preHandler: guards.admin }, async (req) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    const policy = await getNodePolicy(req.workspaceId!, id)
    const allowedActions = [...new Set([...policy.allowedActions, ...DATABASE_ACTIONS])] as CommandAction[]
    const next = await putNodePolicy(req.workspaceId!, id, { allowedActions })
    await audit(req, 'node.database_enable', id, { added: DATABASE_ACTIONS.filter((a) => !policy.allowedActions.includes(a)) })
    return { support: databaseSupport(node, next.allowedActions) }
  })

  /** Create. Engine and name are the only things that must be said. */
  app.post('/infra/nodes/:id/databases', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSchema.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireSupport(req.workspaceId!, node)
    if (body.access === 'public' && !isAdmin(req))
      throw errors.forbidden('Only an admin can open a database to every network. Create it reachable from this host only.')

    const meta = ENGINE_META[body.engine]
    const versions = DATABASE_ENGINES[body.engine] as readonly string[]
    const version = body.version ?? versions[0]!
    if (!versions.includes(version)) throw errors.badRequest('invalid_version', `${meta.label} ${version} is not offered. Pick one of ${versions.join(', ')}.`)

    const memoryMb = body.memoryMb ?? meta.defaultMemoryMb ?? null
    if (memoryMb && meta.minMemoryMb && memoryMb < meta.minMemoryMb)
      throw errors.badRequest('memory_too_low', `${meta.label} needs at least ${meta.minMemoryMb} MB.`)
    const hostMem = ((node.host ?? null) as HostReport | null)?.memTotalMb
    if (memoryMb && hostMem && memoryMb > hostMem)
      throw errors.badRequest('memory_over_host', `This host has ${Math.round(hostMem)} MB of memory in total; ${memoryMb} MB cannot be given to one database.`)

    const existing = await db
      .select({ name: hostDatabases.name, port: hostDatabases.port, secondaryPort: hostDatabases.secondaryPort })
      .from(hostDatabases)
      .where(eq(hostDatabases.nodeId, id))
    if (existing.some((e) => e.name === body.name)) throw errors.conflict('database_exists', `A database named ${body.name} already exists on this host`)
    const taken = new Set(existing.flatMap((e) => [e.port, e.secondaryPort]).filter((p): p is number => p != null))
    const pick = (wanted: number | undefined, preferred: number, label: string): number => {
      if (wanted !== undefined) {
        if (taken.has(wanted)) throw errors.conflict('port_in_use', `Port ${wanted} is already used by another database on this host (${label}).`)
        taken.add(wanted)
        return wanted
      }
      let port = preferred
      while (taken.has(port)) port += 1
      taken.add(port)
      return port
    }
    const port = pick(body.port, meta.port, 'port')
    const secondaryPort = meta.secondaryPort ? pick(body.secondaryPort, meta.secondaryPort, 'second port') : null

    const rowId = newId()
    await vault.put(req.workspaceId!, 'host_database', rowId, 'password', generatePassword())
    let row: Row
    try {
      const [inserted] = await db
        .insert(hostDatabases)
        .values({
          id: rowId,
          workspaceId: req.workspaceId!,
          nodeId: id,
          name: body.name,
          engine: body.engine,
          version,
          port,
          secondaryPort,
          access: body.access,
          memoryMb,
          username: meta.username(body.name),
          database: databaseName(body.name),
          status: 'creating',
          createdBy: req.auth!.userId,
        })
        .returning()
      row = await sendCreate(req, inserted!)
    } catch (err) {
      // nothing reached the host: leave no row and no secret behind
      await db.delete(hostDatabases).where(eq(hostDatabases.id, rowId))
      await vault.removeAll('host_database', rowId)
      throw err
    }
    await audit(req, 'node.database_create', id, { database: body.name, engine: body.engine, version, port, access: body.access, status: row.status })
    return reply.status(201).send(serialize(row, node))
  })

  /** A failed create, sent again as it was. */
  app.post('/infra/nodes/:id/databases/:dbId/retry', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const node = await loadNode(req.workspaceId!, id)
    await requireSupport(req.workspaceId!, node)
    const current = await settleCreate(await loadDatabase(req.workspaceId!, id, dbId))
    if (current.status !== 'failed') throw errors.conflict('not_failed', 'Only a database whose create failed can be tried again')
    const row = await sendCreate(req, current)
    await audit(req, 'node.database_retry', id, { database: current.name, status: row.status })
    return serialize(row, node)
  })

  /** The password and ready-to-paste connection strings. Audited per reveal. */
  app.get('/infra/nodes/:id/databases/:dbId/credentials', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const node = await loadNode(req.workspaceId!, id)
    const row = await loadDatabase(req.workspaceId!, id, dbId)
    const password = await vault.get('host_database', row.id, 'password')
    if (!password) throw errors.notFound('database credentials', dbId)
    await audit(req, 'node.database_reveal', id, { database: row.name })
    const meta = ENGINE_META[row.engine as DatabaseEngine]
    return {
      username: row.username,
      password,
      database: meta.hasDatabase ? row.database : null,
      connections: [
        {
          from: 'host',
          title: 'From this host',
          detail: 'An app or a tool running directly on the same server.',
          urls: connectionUrls(row, password, '127.0.0.1', false),
        },
        {
          from: 'container',
          title: 'From a container on this host',
          detail: `A container attached to the Docker network "ibrahim" reaches it by name (docker run --network ibrahim …).`,
          urls: connectionUrls(row, password, row.name, true),
        },
        ...(row.access === 'public'
          ? [
              {
                from: 'outside',
                title: 'From anywhere',
                detail: node.publicAddress
                  ? 'Reachable from any network that can reach this server. The connection is not encrypted.'
                  : 'Replace <server-address> with this server’s address. The connection is not encrypted.',
                urls: connectionUrls(row, password, node.publicAddress ?? '<server-address>', false),
              },
            ]
          : []),
      ],
    }
  })

  /** start · stop · restart. Stopping keeps the data. */
  app.post('/infra/nodes/:id/databases/:dbId/control', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const body = z.object({ op: z.enum(['start', 'stop', 'restart']) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireSupport(req.workspaceId!, node)
    const current = await settleCreate(await loadDatabase(req.workspaceId!, id, dbId))
    if (current.status === 'creating') throw errors.conflict('still_creating', 'This database is still being created')
    if (current.status === 'failed') throw errors.conflict('create_failed', 'This database was never created — try the create again, or delete it')
    const { res, answer } = await control(req, current, body.op)
    await audit(req, 'node.database_control', id, { database: current.name, op: body.op, status: res.status })
    if (res.status !== 'ok') throw errors.conflict('database_control_failed', failureText(res.stderr, answer, `The agent answered ${res.status}.`))
    const [row] = await db
      .update(hostDatabases)
      .set({ status: body.op === 'stop' ? 'stopped' : 'running', lastError: null, updatedAt: new Date().toISOString() })
      .where(eq(hostDatabases.id, current.id))
      .returning()
    return serialize(row!, node)
  })

  /** The container's last lines — what the database itself printed. */
  app.get('/infra/nodes/:id/databases/:dbId/logs', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const q = z.object({ tail: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireSupport(req.workspaceId!, node)
    const current = await loadDatabase(req.workspaceId!, id, dbId)
    const { res, answer } = await control(req, current, 'logs', q.tail)
    if (res.status !== 'ok') throw errors.conflict('database_logs_failed', failureText(res.stderr, answer, `The agent answered ${res.status}.`))
    return { lines: answer.log ?? [], state: answer.state ?? null, health: answer.health ?? null }
  })

  /**
   * Delete the container AND its data. The name is typed back. `forget` drops only our
   * record (for a host that is gone for good) and says nothing was removed on the host.
   */
  app.post('/infra/nodes/:id/databases/:dbId/delete', { preHandler: guards.admin }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const body = z.object({ confirm: z.string(), forget: z.boolean().optional() }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    const current = await settleCreate(await loadDatabase(req.workspaceId!, id, dbId))
    if (body.confirm !== current.name) throw errors.badRequest('confirm_mismatch', `Type the database name (${current.name}) to delete it`)
    if (current.status === 'creating') throw errors.conflict('still_creating', 'This database is still being created — wait for it to finish, then delete it')
    let detail: string[] = []
    if (!body.forget) {
      await requireSupport(req.workspaceId!, node)
      const { res, answer } = await control(req, current, 'remove')
      if (res.status !== 'ok') throw errors.conflict('database_delete_failed', failureText(res.stderr, answer, `The agent answered ${res.status}.`))
      detail = answer.detail ?? []
    }
    await db.delete(hostDatabases).where(eq(hostDatabases.id, current.id))
    await vault.removeAll('host_database', current.id)
    await audit(req, 'node.database_delete', id, { database: current.name, engine: current.engine, forgot: Boolean(body.forget) })
    return { deleted: true, removedOnHost: !body.forget, detail }
  })

  /**
   * agent → plane: the credentials for a database this node is creating RIGHT NOW. Another
   * node's database, or one whose create has ended, answers as if it did not exist.
   */
  app.post('/infra/agent/databases/:dbId/credentials', async (req) => {
    const node = await authAgent(req)
    const { dbId } = req.params as { dbId: string }
    if (!z.string().uuid().safeParse(dbId).success) throw errors.notFound('database', dbId)
    const [row] = await db
      .select()
      .from(hostDatabases)
      .where(and(eq(hostDatabases.id, dbId), eq(hostDatabases.nodeId, node.id), eq(hostDatabases.status, 'creating')))
      .limit(1)
    const password = row ? await vault.get('host_database', row.id, 'password') : null
    if (!row || !password) throw errors.notFound('database', dbId)
    return { username: row.username, password, database: row.database }
  })
}
