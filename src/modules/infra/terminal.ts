import { URL } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Client as SshClient, type ConnectConfig } from 'ssh2'
import { WebSocket, WebSocketServer } from 'ws'
import { pino } from 'pino'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'
import { vault } from '../../lib/vault.js'
import { writeAudit } from '../../lib/audit.js'
import { platformS3Region } from '../../lib/storage.js'
import { issueCommand } from './command-service.js'
import { PUSH_CHANNEL } from './commands.js'
import { loadNode, type InfraNodeRow } from './service.js'
import type { SshConfig } from './schemas.js'

/**
 * §14.1 task 2 + PLAN_2 P6 — audited browser terminal over WebSocket, with two
 * interchangeable back-ends behind one bridge:
 *
 * - **ssh** — server-side ssh2 shell using the node's vault key. The original
 *   bridge; kept for agentless hosts, which is why limitation #4 stays half-true.
 * - **agent** — a pty on the host, opened by a *signed* `terminal-open` command
 *   over the agent channel. No inbound SSH, no key on the plane.
 *
 * Both share the ticket, the audit records, and the optional S3 transcript, so
 * "which shell did this operator use" changes nothing about what is recorded.
 *
 * Security shape of the agent mode: the pty is authorised **once**, by a signed
 * envelope the agent verifies like any other command. The keystrokes that follow
 * are not individually signed — they are frames scoped to a session id the agent
 * only knows because it verified that envelope. Signing every keystroke would put
 * an Ed25519 operation in the interactive path for no additional guarantee, since
 * an attacker who can inject frames on an authenticated agent socket already owns
 * the channel.
 */

const log = pino({ name: 'infra-terminal', level: config.LOG_LEVEL })
const WS_PATH = '/ws/node-terminal'
const TERM_KEY = (sessionId: string) => `infra:term:${sessionId}`

/** Session → node binding, so the agent-ws handler can refuse a relay for someone else's session. */
export const TERM_NODE_KEY = (sessionId: string) => `infra:term-node:${sessionId}`
/** agent → plane pty output, fanned across processes (the socket may be held elsewhere). */
export const TERM_OUT_CHANNEL = (sessionId: string) => `infra:term-out:${sessionId}`

export type TerminalMode = 'ssh' | 'agent'

export interface TerminalSession {
  nodeId: string
  workspaceId: string
  userId: string
  record: boolean
  mode: TerminalMode
  cols: number
  rows: number
}

export async function storeTerminalSession(app: FastifyInstance, sessionId: string, session: TerminalSession): Promise<void> {
  await app.redis.set(TERM_KEY(sessionId), JSON.stringify(session), 'EX', config.INFRA_TERMINAL_TTL_SECONDS)
}

async function takeTerminalSession(app: FastifyInstance, sessionId: string): Promise<TerminalSession | null> {
  // single-use: consume the session so a ticket can't be replayed into a 2nd shell
  const raw = await app.redis.getdel(TERM_KEY(sessionId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as TerminalSession
  } catch {
    return null
  }
}

export function terminalWsUrl(sessionId: string, token: string): string {
  const base = config.PUBLIC_URL.replace(/^http/, 'ws').replace(/\/$/, '')
  return `${base}${WS_PATH}?session=${encodeURIComponent(sessionId)}&token=${encodeURIComponent(token)}`
}

function sshConnectConfig(node: InfraNodeRow, key: string): ConnectConfig {
  const ssh = node.ssh as SshConfig | null
  if (!ssh?.host) throw new Error('node has no ssh config')
  return { host: ssh.host, port: ssh.port ?? 22, username: ssh.user, privateKey: key, readyTimeout: 15_000 }
}

async function uploadRecording(sessionId: string, workspaceId: string, transcript: Buffer): Promise<void> {
  if (!config.S3_ENDPOINT || !config.S3_ACCESS_KEY || !config.S3_SECRET_KEY) {
    log.warn({ sessionId }, 'terminal recording dropped: S3 not configured')
    return
  }
  const client = new S3Client({
    endpoint: config.S3_ENDPOINT,
    region: platformS3Region(),
    forcePathStyle: true,
    credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
  })
  const key = `terminal-recordings/${workspaceId}/${sessionId}.log`
  await client.send(new PutObjectCommand({ Bucket: config.S3_BUCKET, Key: key, Body: transcript }))
  log.info({ sessionId, key }, 'terminal recording archived')
}

/** Frame parsing is shared: the browser speaks the same protocol to both back-ends. */
type ClientFrame = { type?: string; data?: string; cols?: number; rows?: number }

const parseFrame = (text: string): ClientFrame | null => {
  try {
    return JSON.parse(text) as ClientFrame
  } catch {
    return null
  }
}

/** Attach the WS server to the underlying http server and bridge to ssh or the agent. */
export function setupTerminalWebSocket(app: FastifyInstance): void {
  const wss = new WebSocketServer({ noServer: true })
  // dedicated subscriber: the shared client is in subscribe mode for the realtime hub
  const sub = createRedis('node-terminal-sub')
  /** sessionId → the browser socket waiting on that pty, in THIS process */
  const agentSessions = new Map<string, (frame: Record<string, unknown>) => void>()

  sub.on('message', (channel: string, raw: string) => {
    const handler = agentSessions.get(channel.slice('infra:term-out:'.length))
    if (!handler) return
    try {
      handler(JSON.parse(raw) as Record<string, unknown>)
    } catch {
      /* malformed relay frame — drop it rather than killing the session */
    }
  })

  app.addHook('onClose', async () => {
    agentSessions.clear()
    sub.disconnect()
  })

  app.server.on('upgrade', (req, socket, head) => {
    let pathname: string
    try {
      pathname = new URL(req.url ?? '', 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    if (pathname !== WS_PATH) return // not ours — leave for any other upgrade handler
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleConnection(app, ws, req.url ?? '')
    })
  })

  async function handleConnection(app: FastifyInstance, ws: WebSocket, rawUrl: string): Promise<void> {
    const url = new URL(rawUrl, 'http://localhost')
    const sessionId = url.searchParams.get('session') ?? ''
    const token = url.searchParams.get('token') ?? ''

    const ticket = app.realtime.verifyTicket(token)
    const channel = `node-terminal:${sessionId}`
    if (!ticket || !ticket.channels.includes(channel)) {
      ws.close(4401, 'invalid ticket')
      return
    }
    const session = await takeTerminalSession(app, sessionId)
    if (!session || session.userId !== ticket.userId) {
      ws.close(4401, 'session expired')
      return
    }

    let node: InfraNodeRow
    try {
      node = await loadNode(session.workspaceId, session.nodeId)
    } catch {
      ws.close(4404, 'node unavailable')
      return
    }

    const transcript: Buffer[] = []
    const record = session.record
    const audit = (action: string, metadata?: Record<string, unknown>): void => {
      void writeAudit({
        workspaceId: session.workspaceId,
        actorId: session.userId,
        action,
        resourceType: 'node',
        resourceId: node.id,
        metadata: { sessionId, mode: session.mode, ...metadata },
      }).catch(() => {})
    }
    const archive = (): void => {
      if (record && transcript.length > 0) {
        void uploadRecording(sessionId, session.workspaceId, Buffer.concat(transcript)).catch((err) =>
          log.warn({ err: (err as Error).message, sessionId }, 'recording upload failed'),
        )
      }
    }

    if (session.mode === 'agent') {
      await bridgeAgent(app, ws, sessionId, session, node, { transcript, record, audit, archive })
      return
    }
    await bridgeSsh(ws, sessionId, session, node, { transcript, record, audit, archive })
  }

  interface BridgeContext {
    transcript: Buffer[]
    record: boolean
    audit: (action: string, metadata?: Record<string, unknown>) => void
    archive: () => void
  }

  // ---- agent bridge (PLAN_2 P6) ----------------------------------------------------------

  async function bridgeAgent(
    app: FastifyInstance,
    ws: WebSocket,
    sessionId: string,
    session: TerminalSession,
    node: InfraNodeRow,
    ctx: BridgeContext,
  ): Promise<void> {
    let closed = false
    const push = (op: string, extra: Record<string, unknown> = {}): Promise<unknown> =>
      app.redis.publish(PUSH_CHANNEL(node.id), JSON.stringify({ type: 'terminal', sessionId, op, ...extra }))

    const finish = (reason: string): void => {
      if (closed) return
      closed = true
      ctx.audit('node.terminal_stop', { reason, recorded: ctx.record })
      ctx.archive()
      agentSessions.delete(sessionId)
      void sub.unsubscribe(TERM_OUT_CHANNEL(sessionId)).catch(() => {})
      void app.redis.del(TERM_NODE_KEY(sessionId)).catch(() => {})
      void push('close').catch(() => {})
      if (ws.readyState === WebSocket.OPEN) ws.close()
    }

    // bind the session to the node BEFORE the command goes out: the agent may
    // answer faster than the next await, and an unbound relay frame is dropped
    await app.redis.set(TERM_NODE_KEY(sessionId), node.id, 'EX', config.INFRA_TERMINAL_TTL_SECONDS)
    agentSessions.set(sessionId, (frame) => {
      if (frame.op === 'data' && typeof frame.data === 'string') {
        if (ctx.record) ctx.transcript.push(Buffer.from(frame.data))
        if (ws.readyState === WebSocket.OPEN) ws.send(frame.data)
        return
      }
      if (frame.op === 'exit') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'exit', code: frame.code ?? null }))
        }
        finish('agent-exit')
      }
    })
    await sub.subscribe(TERM_OUT_CHANNEL(sessionId))

    try {
      // signed like any other actuation: the per-node allowlist decides whether this
      // host offers a shell at all, and the agent verifies the signature before it forks
      await issueCommand({
        redis: app.redis,
        workspaceId: session.workspaceId,
        nodeId: node.id,
        action: 'terminal-open',
        params: { sessionId, cols: session.cols, rows: session.rows, shell: 'bash' },
        actor: { type: 'user', id: session.userId },
      })
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', message: (err as Error).message }))
      finish('open-refused')
      return
    }

    ctx.audit('node.terminal_start', { recorded: ctx.record })
    if (ctx.record) ctx.transcript.push(Buffer.from(`# session ${sessionId} start ${new Date().toISOString()}\n`))

    ws.on('message', (data: Buffer) => {
      const text = data.toString('utf8')
      const frame = parseFrame(text)
      if (frame?.type === 'resize' && typeof frame.cols === 'number' && typeof frame.rows === 'number') {
        void push('resize', { cols: frame.cols, rows: frame.rows }).catch(() => {})
        return
      }
      const input = frame?.type === 'stdin' && typeof frame.data === 'string' ? frame.data : text
      if (ctx.record) ctx.transcript.push(Buffer.from(input))
      void push('stdin', { data: input }).catch(() => finish('relay-error'))
    })
    ws.on('close', () => finish('ws-close'))
    ws.on('error', () => finish('ws-error'))
  }

  // ---- ssh bridge (§14.1) ------------------------------------------------------------------

  async function bridgeSsh(
    ws: WebSocket,
    sessionId: string,
    session: TerminalSession,
    node: InfraNodeRow,
    ctx: BridgeContext,
  ): Promise<void> {
    const key = await vault.get('node', node.id, 'ssh_private_key').catch(() => null)
    if (!key) {
      ws.close(4412, 'node has no ssh key')
      return
    }

    const ssh = new SshClient()
    let closed = false
    const finish = (reason: string): void => {
      if (closed) return
      closed = true
      ctx.audit('node.terminal_stop', { reason, recorded: ctx.record })
      ctx.archive()
      try {
        ssh.end()
      } catch {
        /* already gone */
      }
      if (ws.readyState === WebSocket.OPEN) ws.close()
    }

    ssh.on('ready', () => {
      ssh.shell({ term: 'xterm-color', rows: session.rows, cols: session.cols, height: 480, width: 640 }, (err, stream) => {
        if (err) {
          ws.send(JSON.stringify({ type: 'error', message: err.message }))
          finish('shell-error')
          return
        }
        ctx.audit('node.terminal_start', { recorded: ctx.record })
        if (ctx.record) ctx.transcript.push(Buffer.from(`# session ${sessionId} start ${new Date().toISOString()}\n`))

        stream.on('data', (chunk: Buffer) => {
          if (ctx.record) ctx.transcript.push(chunk)
          if (ws.readyState === WebSocket.OPEN) ws.send(chunk.toString('utf8'))
        })
        stream.stderr.on('data', (chunk: Buffer) => {
          if (ctx.record) ctx.transcript.push(chunk)
          if (ws.readyState === WebSocket.OPEN) ws.send(chunk.toString('utf8'))
        })
        stream.on('close', () => finish('stream-close'))

        ws.on('message', (data: Buffer) => {
          const text = data.toString('utf8')
          const frame = parseFrame(text)
          if (frame?.type === 'resize' && typeof frame.cols === 'number' && typeof frame.rows === 'number') {
            stream.setWindow(frame.rows, frame.cols, 0, 0)
            return
          }
          const input = frame?.type === 'stdin' && typeof frame.data === 'string' ? frame.data : text
          if (ctx.record) ctx.transcript.push(Buffer.from(input))
          stream.write(input)
        })
      })
    })
    ssh.on('error', (err) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', message: err.message }))
      finish('ssh-error')
    })
    ws.on('close', () => finish('ws-close'))
    ws.on('error', () => finish('ws-error'))

    try {
      ssh.connect(sshConnectConfig(node, key))
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', message: (err as Error).message }))
      finish('connect-error')
    }
  }
}
