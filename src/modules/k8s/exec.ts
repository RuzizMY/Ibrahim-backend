import { PassThrough, Writable } from 'node:stream'
import { URL } from 'node:url'
import { Exec } from '@kubernetes/client-node'
import type { FastifyInstance } from 'fastify'
import { pino } from 'pino'
import { WebSocket, WebSocketServer } from 'ws'
import { config } from '../../config.js'
import { writeAudit } from '../../lib/audit.js'
import { putObject, s3Configured } from '../../lib/storage.js'
import { apisFor, kubeConfigFor, type ClusterRow } from './client.js'
import { rolloutStatus, runOperation } from './ops.js'
import { getResource, listResources, podLogs } from './reader.js'
import { assertOperationAllowed, type WorkspaceRole } from './rbac.js'
import { loadCluster } from './service.js'
import { K8S_VERBS, type K8sVerb, type OperationInput } from './schemas.js'

/**
 * PLAN_5 K2 — pod exec and a browser kubectl session, over one WebSocket.
 *
 * Modelled on `infra/terminal.ts` (ticketed, single-use session, expiry-bounded,
 * optional transcript) and deliberately **not** modifying it. Two modes:
 *
 * - **exec** — a real `kubectl exec`: the API server's exec subprotocol, via the
 *   client's `Exec` helper. Whatever the container's shell can do, this can do.
 *
 * - **kubectl** — a server-side command INTERPRETER over the K1 reader and the
 *   K2 verbs. It is not a kubectl binary and does not shell out to one: no
 *   binary on the plane, no kubeconfig written to disk, and — the reason it is
 *   built this way — every command still passes the RBAC gate and lands in
 *   `k8s_operations`. A real `kubectl` would bypass both. The cost is an
 *   explicit, finite command set; `help` prints it, and anything outside it is
 *   refused rather than silently misunderstood.
 */

const log = pino({ name: 'k8s-exec', level: config.LOG_LEVEL })
const WS_PATH = '/ws/k8s-exec'
const SESSION_KEY = (sessionId: string) => `k8s:exec:${sessionId}`

export type ExecMode = 'exec' | 'kubectl'

export interface ExecSession {
  clusterId: string
  workspaceId: string
  userId: string
  /** carried so the interpreter can re-check RBAC per command, not just at open */
  role: WorkspaceRole
  mode: ExecMode
  namespace: string
  pod?: string
  container?: string
  command: string[]
  record: boolean
}

export async function storeExecSession(app: FastifyInstance, sessionId: string, session: ExecSession): Promise<void> {
  await app.redis.set(SESSION_KEY(sessionId), JSON.stringify(session), 'EX', config.K8S_EXEC_TTL_SECONDS)
}

async function takeExecSession(app: FastifyInstance, sessionId: string): Promise<ExecSession | null> {
  // single-use, same as the node terminal: a ticket must not open two shells
  const raw = await app.redis.getdel(SESSION_KEY(sessionId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as ExecSession
  } catch {
    return null
  }
}

export function execWsUrl(sessionId: string, token: string): string {
  const base = config.PUBLIC_URL.replace(/^http/, 'ws').replace(/\/$/, '')
  return `${base}${WS_PATH}?session=${encodeURIComponent(sessionId)}&token=${encodeURIComponent(token)}`
}

async function archiveTranscript(sessionId: string, workspaceId: string, chunks: Buffer[]): Promise<void> {
  if (chunks.length === 0) return
  if (!s3Configured()) {
    log.warn({ sessionId }, 'k8s session recording dropped: S3 not configured')
    return
  }
  const key = `k8s-sessions/${workspaceId}/${sessionId}.log`
  await putObject(key, Buffer.concat(chunks), 'text/plain')
  log.info({ sessionId, key }, 'k8s session recording archived')
}

type ClientFrame = { type?: string; data?: string; cols?: number; rows?: number }

const parseFrame = (text: string): ClientFrame | null => {
  try {
    return JSON.parse(text) as ClientFrame
  } catch {
    return null
  }
}

// ---- kubectl interpreter -----------------------------------------------------------------

const HELP = `Supported commands (server-side interpreter — not a kubectl binary):

  get <kind> [name] [-n ns] [-l selector]   list or show one object
  describe <kind> <name> [-n ns]            object detail as JSON
  logs <pod> [-c container] [-n ns] [--previous] [--tail N]
  top nodes | top pods [-n ns]              metrics.k8s.io, when installed
  scale <kind>/<name> --replicas=N [-n ns]
  rollout restart|undo|status <kind>/<name> [-n ns]
  delete <kind> <name> [-n ns]
  cordon|uncordon|drain <node>
  ns [name]                                 show or set the default namespace
  help

Every mutating command is permission-checked and written to the operations log.`

interface ParsedCommand {
  args: string[]
  flags: Record<string, string | boolean>
}

function parseCommand(line: string): ParsedCommand {
  const tokens = line.trim().split(/\s+/).filter(Boolean)
  const args: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token === '-n' || token === '--namespace') {
      flags.namespace = tokens[++i] ?? ''
    } else if (token === '-c' || token === '--container') {
      flags.container = tokens[++i] ?? ''
    } else if (token === '-l' || token === '--selector') {
      flags.selector = tokens[++i] ?? ''
    } else if (token.startsWith('--')) {
      const [name, value] = token.slice(2).split('=', 2)
      flags[name!] = value ?? true
    } else {
      args.push(token)
    }
  }
  return { args, flags }
}

/** `deployment/api` and `deployments api` both address the same thing; normalize to plural. */
function splitRef(token: string): { kind: string; name: string } | null {
  const [rawKind, name] = token.includes('/') ? token.split('/', 2) : [token, '']
  if (!rawKind || !name) return null
  return { kind: pluralize(rawKind), name }
}

const ALIASES: Record<string, string> = {
  po: 'pods',
  pod: 'pods',
  deploy: 'deployments',
  deployment: 'deployments',
  sts: 'statefulsets',
  statefulset: 'statefulsets',
  ds: 'daemonsets',
  daemonset: 'daemonsets',
  rs: 'replicasets',
  replicaset: 'replicasets',
  svc: 'services',
  service: 'services',
  ing: 'ingresses',
  ingress: 'ingresses',
  cm: 'configmaps',
  configmap: 'configmaps',
  ns: 'namespaces',
  namespace: 'namespaces',
  no: 'nodes',
  node: 'nodes',
  pvc: 'persistentvolumeclaims',
  pv: 'persistentvolumes',
  sc: 'storageclasses',
  hpa: 'horizontalpodautoscalers',
  pdb: 'poddisruptionbudgets',
  job: 'jobs',
  cj: 'cronjobs',
  cronjob: 'cronjobs',
  ev: 'events',
  event: 'events',
  secret: 'secrets',
  sa: 'serviceaccounts',
  serviceaccount: 'serviceaccounts',
}

const pluralize = (kind: string): string => ALIASES[kind.toLowerCase()] ?? kind.toLowerCase()

/** Column layout close enough to kubectl's that muscle memory still reads it. */
function tabulate(rows: string[][]): string {
  if (rows.length === 0) return ''
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  return rows.map((r) => r.map((cell, i) => (cell ?? '').padEnd(widths[i]!)).join('   ').trimEnd()).join('\n')
}

interface InterpreterState {
  cluster: ClusterRow
  session: ExecSession
  namespace: string
}

async function runKubectl(state: InterpreterState, line: string): Promise<string> {
  const { args, flags } = parseCommand(line)
  const verb = args[0]?.toLowerCase()
  if (!verb) return ''
  const ns = typeof flags.namespace === 'string' && flags.namespace ? flags.namespace : state.namespace

  /** Mutating commands funnel here so the gate and the log are impossible to skip. */
  const mutate = async (input: OperationInput): Promise<string> => {
    const binding = await assertOperationAllowed(state.session.workspaceId, state.session.userId, state.session.role, {
      clusterId: state.cluster.id,
      namespace: input.namespace,
      verb: input.verb,
    })
    const { operation, result } = await runOperation(
      state.cluster,
      { type: 'user', id: state.session.userId },
      input,
      { bindingId: binding?.id ?? null },
    )
    return `${operation.verb} ${input.kind}/${input.name} ok\n${JSON.stringify(result, null, 2)}`
  }

  switch (verb) {
    case 'help':
      return HELP

    case 'ns': {
      const next = args[1]
      if (!next) return `namespace: ${state.namespace || '(all)'}`
      state.namespace = next === '-' || next === 'all' ? '' : next
      return `namespace: ${state.namespace || '(all)'}`
    }

    case 'get': {
      const kind = pluralize(args[1] ?? '')
      if (!kind) return 'usage: get <kind> [name] [-n ns]'
      const name = args[2]
      const list = await listResources(state.cluster, kind, {
        limit: 200,
        ...(ns ? { namespace: ns } : {}),
        ...(typeof flags.selector === 'string' ? { labelSelector: flags.selector } : {}),
      })
      const items = name ? list.items.filter((i) => i.name === name) : list.items
      if (items.length === 0) return `No ${kind} found${ns ? ` in namespace ${ns}` : ''}.`
      const header = list.namespaced ? ['NAMESPACE', 'NAME', 'STATUS', 'AGE'] : ['NAME', 'STATUS', 'AGE']
      const age = (iso: string | null) => (iso ? `${Math.round((Date.now() - new Date(iso).getTime()) / 60000)}m` : '-')
      return tabulate([
        header,
        ...items.map((i) =>
          list.namespaced
            ? [i.namespace ?? '', i.name, i.status, age(i.createdAt)]
            : [i.name, i.status, age(i.createdAt)],
        ),
      ])
    }

    case 'describe': {
      const kind = pluralize(args[1] ?? '')
      const name = args[2]
      if (!kind || !name) return 'usage: describe <kind> <name> [-n ns]'
      const detail = await getResource(state.cluster, kind, name, ns)
      return JSON.stringify(detail.summary, null, 2)
    }

    case 'logs': {
      const pod = args[1]
      if (!pod) return 'usage: logs <pod> [-c container] [-n ns] [--previous] [--tail N]'
      if (!ns) return 'logs needs a namespace — use -n <ns> or `ns <name>` first'
      const tail = typeof flags.tail === 'string' ? Number(flags.tail) : 200
      const result = await podLogs(state.cluster, {
        namespace: ns,
        pod,
        ...(typeof flags.container === 'string' ? { container: flags.container } : {}),
        previous: flags.previous === true,
        tailLines: Number.isFinite(tail) ? Math.min(Math.max(tail, 1), 5000) : 200,
        timestamps: false,
      })
      return result.logs || '(no output)'
    }

    case 'top': {
      const what = args[1]?.toLowerCase()
      const apis = await apisFor(state.cluster)
      try {
        if (what === 'nodes' || what === 'node' || what === 'no') {
          const metrics = await apis.metrics.getNodeMetrics()
          return tabulate([
            ['NAME', 'CPU', 'MEMORY'],
            ...metrics.items.map((n) => [n.metadata.name, n.usage.cpu, n.usage.memory]),
          ])
        }
        const metrics = await apis.metrics.getPodMetrics(ns || undefined)
        return tabulate([
          ['NAMESPACE', 'NAME', 'CPU', 'MEMORY'],
          ...metrics.items.flatMap((p) =>
            p.containers.map((c) => [p.metadata.namespace, `${p.metadata.name}/${c.name}`, c.usage.cpu, c.usage.memory]),
          ),
        ])
      } catch {
        return 'metrics.k8s.io is unavailable — is metrics-server installed?'
      }
    }

    case 'scale': {
      const ref = splitRef(args[1] ?? '')
      const replicas = Number(flags.replicas)
      if (!ref || !Number.isFinite(replicas)) return 'usage: scale <kind>/<name> --replicas=N [-n ns]'
      return mutate({ verb: 'scale', kind: ref.kind, namespace: ns, name: ref.name, replicas })
    }

    case 'rollout': {
      const sub = args[1]?.toLowerCase()
      const ref = splitRef(args[2] ?? '')
      if (!sub || !ref) return 'usage: rollout restart|undo|status <kind>/<name> [-n ns]'
      if (sub === 'restart') return mutate({ verb: 'restart', kind: ref.kind, namespace: ns, name: ref.name })
      if (sub === 'undo') {
        return mutate({ verb: 'rollout-undo', kind: 'deployments', namespace: ns, name: ref.name })
      }
      if (sub === 'status') {
        const kind = ref.kind as 'deployments' | 'statefulsets' | 'daemonsets'
        return JSON.stringify(await rolloutStatus(state.cluster, { kind, namespace: ns, name: ref.name }), null, 2)
      }
      return `unknown rollout subcommand "${sub}"`
    }

    case 'delete': {
      const ref = args[1]?.includes('/') ? splitRef(args[1]) : { kind: pluralize(args[1] ?? ''), name: args[2] ?? '' }
      if (!ref?.kind || !ref.name) return 'usage: delete <kind> <name> [-n ns]'
      return mutate({ verb: 'delete', kind: ref.kind, namespace: ns, name: ref.name })
    }

    case 'cordon':
    case 'uncordon': {
      const name = args[1]
      if (!name) return `usage: ${verb} <node>`
      return mutate({ verb, kind: 'nodes', namespace: '', name })
    }

    case 'drain': {
      const name = args[1]
      if (!name) return 'usage: drain <node>'
      return mutate({
        verb: 'drain',
        kind: 'nodes',
        namespace: '',
        name,
        gracePeriodSeconds: 30,
        ignoreDaemonSets: true,
        deleteEmptyDirData: flags['delete-emptydir-data'] === true,
        maxPods: 100,
      })
    }

    default:
      // apply/edit/patch are deliberately absent — a free-form write path would
      // sidestep the verb allowlist that makes the operations log meaningful
      return K8S_VERBS.includes(verb as K8sVerb)
        ? `"${verb}" is available as an API operation but not in this shell — use the object's action menu.`
        : `unknown command "${verb}" — type help`
  }
}

// ---- websocket bridge --------------------------------------------------------------------

export function setupK8sExecWebSocket(app: FastifyInstance): void {
  const wss = new WebSocketServer({ noServer: true })

  app.server.on('upgrade', (req, socket, head) => {
    let pathname: string
    try {
      pathname = new URL(req.url ?? '', 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    if (pathname !== WS_PATH) return // not ours — the node terminal has its own handler
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleConnection(ws, req.url ?? '')
    })
  })

  async function handleConnection(ws: WebSocket, rawUrl: string): Promise<void> {
    const url = new URL(rawUrl, 'http://localhost')
    const sessionId = url.searchParams.get('session') ?? ''
    const token = url.searchParams.get('token') ?? ''

    const ticket = app.realtime.verifyTicket(token)
    if (!ticket || !ticket.channels.includes(`k8s-exec:${sessionId}`)) {
      ws.close(4401, 'invalid ticket')
      return
    }
    const session = await takeExecSession(app, sessionId)
    if (!session || session.userId !== ticket.userId) {
      ws.close(4401, 'session expired')
      return
    }

    let cluster: ClusterRow
    try {
      cluster = await loadCluster(session.workspaceId, session.clusterId)
    } catch {
      ws.close(4404, 'cluster unavailable')
      return
    }

    const transcript: Buffer[] = []
    const capture = (text: string): void => {
      if (session.record) transcript.push(Buffer.from(text))
    }
    const send = (text: string): void => {
      capture(text)
      if (ws.readyState === WebSocket.OPEN) ws.send(text)
    }

    const audit = (action: string, metadata?: Record<string, unknown>): void => {
      void writeAudit({
        workspaceId: session.workspaceId,
        actorId: session.userId,
        action,
        resourceType: 'k8s_cluster',
        resourceId: cluster.id,
        metadata: { sessionId, mode: session.mode, namespace: session.namespace, pod: session.pod, ...metadata },
      }).catch(() => {})
    }

    let closed = false
    const finish = (reason: string, cleanup?: () => void): void => {
      if (closed) return
      closed = true
      audit('k8s.session_stop', { reason, recorded: session.record })
      if (session.record) {
        void archiveTranscript(sessionId, session.workspaceId, transcript).catch((err) =>
          log.warn({ err: (err as Error).message, sessionId }, 'recording upload failed'),
        )
      }
      cleanup?.()
      if (ws.readyState === WebSocket.OPEN) ws.close()
    }

    audit('k8s.session_start', { recorded: session.record })
    if (session.mode === 'kubectl') {
      await runInterpreter(ws, cluster, session, { send, finish })
      return
    }
    await runPodExec(ws, cluster, session, { send, finish })
  }

  interface BridgeIo {
    send: (text: string) => void
    finish: (reason: string, cleanup?: () => void) => void
  }

  async function runInterpreter(
    ws: WebSocket,
    cluster: ClusterRow,
    session: ExecSession,
    io: BridgeIo,
  ): Promise<void> {
    const state: InterpreterState = { cluster, session, namespace: session.namespace }
    io.send(`connected to ${cluster.name} (interpreter session) — type help\n`)
    io.send(`${state.namespace || 'all-namespaces'}$ `)

    let line = ''
    let busy = false

    ws.on('message', (data: Buffer) => {
      const text = data.toString('utf8')
      const frame = parseFrame(text)
      const input = frame?.type === 'stdin' && typeof frame.data === 'string' ? frame.data : text
      if (frame?.type === 'resize') return

      for (const ch of input) {
        if (ch === '\r' || ch === '\n') {
          const command = line
          line = ''
          io.send('\n')
          if (!command.trim()) {
            io.send(`${state.namespace || 'all-namespaces'}$ `)
            continue
          }
          if (busy) {
            io.send('busy — wait for the previous command\n')
            continue
          }
          busy = true
          void runKubectl(state, command)
            .then((out) => io.send(out.endsWith('\n') || out === '' ? out : `${out}\n`))
            .catch((err: unknown) => io.send(`error: ${(err as Error).message}\n`))
            .finally(() => {
              busy = false
              io.send(`${state.namespace || 'all-namespaces'}$ `)
            })
          continue
        }
        if (ch === '\x7f' || ch === '\b') {
          if (line.length > 0) {
            line = line.slice(0, -1)
            io.send('\b \b')
          }
          continue
        }
        // control characters other than backspace are not meaningful to an
        // interpreter with no running process to signal
        if (ch < ' ') continue
        line += ch
        io.send(ch)
      }
    })
    ws.on('close', () => io.finish('ws-close'))
    ws.on('error', () => io.finish('ws-error'))
  }

  async function runPodExec(ws: WebSocket, cluster: ClusterRow, session: ExecSession, io: BridgeIo): Promise<void> {
    if (!session.pod || !session.namespace) {
      io.send('exec requires a namespace and a pod\n')
      io.finish('bad-session')
      return
    }
    const kc = await kubeConfigFor(cluster)
    const exec = new Exec(kc)
    const stdin = new PassThrough()
    const toClient = (): Writable =>
      new Writable({
        write(chunk: Buffer, _enc, cb) {
          io.send(chunk.toString('utf8'))
          cb()
        },
      })

    let socket: WebSocket | null = null
    try {
      socket = (await exec.exec(
        session.namespace,
        session.pod,
        session.container ?? '',
        session.command,
        toClient(),
        toClient(),
        stdin,
        true,
        (status) => {
          io.send(`\n[exited: ${status.status ?? 'Unknown'}${status.message ? ` — ${status.message}` : ''}]\n`)
          io.finish('exec-exit')
        },
      )) as unknown as WebSocket
    } catch (err) {
      io.send(`error: ${(err as Error).message}\n`)
      io.finish('exec-failed')
      return
    }

    ws.on('message', (data: Buffer) => {
      const text = data.toString('utf8')
      const frame = parseFrame(text)
      if (frame?.type === 'resize') return // the API server resize channel is not wired; the shell defaults hold
      const input = frame?.type === 'stdin' && typeof frame.data === 'string' ? frame.data : text
      stdin.write(input)
    })
    const closeUpstream = () => {
      try {
        socket?.close()
      } catch {
        /* already gone */
      }
    }
    ws.on('close', () => io.finish('ws-close', closeUpstream))
    ws.on('error', () => io.finish('ws-error', closeUpstream))
  }
}
