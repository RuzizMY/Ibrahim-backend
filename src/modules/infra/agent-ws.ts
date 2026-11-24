import { URL } from 'node:url'
import { appendCommandOutput, commandOutputSchema } from './command-output.js'
import type { FastifyInstance } from 'fastify'
import { pino } from 'pino'
import { WebSocket, WebSocketServer } from 'ws'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { isoTimestamp, issueNonce, verifyHandshake } from './credentials.js'
import { recordCommandResult } from './command-service.js'
import { PRESENCE_KEY, PUSH_CHANNEL, loadLogRequest } from './commands.js'
import { TERM_NODE_KEY, TERM_OUT_CHANNEL } from './terminal.js'
import { agentIngestSchema, agentLogsSchema, type ContainerStat } from './schemas.js'
import { commandResultSchema } from './protocol.js'
import { applyHeartbeat, nodeByAgentToken, writeNodeMetrics, type InfraNodeRow } from './service.js'
import { markAgentLink } from './agent-events.js'
import { recordCollectorReport } from '../telemetry/collectors.js'

/**
 * PLAN_2 P1 — persistent agent channel over WSS. Replaces the 15 s poll with a
 * push socket: command dispatch drops from up to `INFRA_AGENT_INTERVAL_SECONDS` to
 * one Redis publish plus a socket write.
 *
 * Handshake (see credentials.ts for why this is application-layer, not TLS mTLS):
 *   client → connects to /ws/agent with `Authorization: Bearer <agentToken>`
 *   server → { type: 'challenge', nonce }
 *   client → { type: 'auth', signature }        ed25519 over the nonce
 *   server → { type: 'ready', ... }             or closes with a 44xx code
 *
 * After `ready` the socket carries `ingest`, `result`, `logs`, and `pong` from the
 * agent, and `command` from the plane. The HTTP poll endpoints stay live for
 * restricted networks — an agent that cannot hold a socket degrades to 15 s latency
 * rather than losing actuation (PLAN_2 §3.1 fallback row).
 */

const log = pino({ name: 'infra-agent-ws', level: config.LOG_LEVEL })

export const WS_PATH = '/ws/agent'

/** Advertised to the agent at enrolment so the socket URL is not hard-coded on hosts. */
export function agentWsUrl(): string {
  return `${config.PUBLIC_URL.replace(/^http/, 'ws').replace(/\/$/, '')}${WS_PATH}`
}

/** WS close codes, 4000+ is the application-defined range. */
const CLOSE = {
  unauthorized: 4401,
  forbidden: 4403,
  timeout: 4408,
  rateLimited: 4429,
  backpressure: 4413,
  serverError: 4500,
} as const

// ---- per-connection rate limiting ------------------------------------------------------

/**
 * Token bucket per socket (§P1 "per-node inbound rate limits"). An agent that floods
 * the plane is disconnected rather than throttled: it has a poll fallback and a
 * reconnect backoff, so dropping it is cheaper than buffering it.
 */
class RateBucket {
  private tokens: number
  private last = Date.now()

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {
    this.tokens = capacity
  }

  take(now: number): boolean {
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSecond)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

export function setupAgentWebSocket(app: FastifyInstance): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.INFRA_AGENT_WS_MAX_PAYLOAD_BYTES })
  // dedicated subscriber: the shared client is in subscribe mode for the realtime hub
  const sub = createRedis('agent-ws-sub')
  /** nodeId → live sockets in THIS process (a node reconnecting may briefly have two) */
  const sockets = new Map<string, Set<WebSocket>>()

  sub.on('message', (channel: string, raw: string) => {
    const nodeId = channel.slice('infra:agent-push:'.length)
    const set = sockets.get(nodeId)
    if (!set?.size) return
    for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(raw)
  })

  app.server.on('upgrade', (req, socket, head) => {
    let pathname: string
    try {
      pathname = new URL(req.url ?? '', 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    if (pathname !== WS_PATH) return // not ours — the terminal bridge has its own handler
    const bearer = req.headers.authorization
    const ip = req.socket.remoteAddress ?? undefined
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleConnection(ws, bearer, ip).catch((err) => {
        log.error({ err: (err as Error).message }, 'agent ws connection failed')
        if (ws.readyState === WebSocket.OPEN) ws.close(CLOSE.serverError, 'internal error')
      })
    })
  })

  app.addHook('onClose', async () => {
    // terminate via wss.clients, not the authed map: a socket that connected but never
    // completed the handshake is still an open upgrade, and http.Server.close() will
    // block on it forever
    for (const ws of wss.clients) ws.terminate()
    sockets.clear()
    wss.close()
    sub.disconnect()
  })

  async function handleConnection(ws: WebSocket, bearer: string | undefined, ip?: string): Promise<void> {
    // WS clients can set headers (unlike EventSource), so the agent token rides the
    // Authorization header and never lands in a URL or a proxy access log
    const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length) : null
    const resolved = token ? await nodeByAgentToken(token) : null
    if (!resolved) {
      ws.close(CLOSE.unauthorized, 'invalid agent token')
      return
    }
    const node: InfraNodeRow = resolved

    const nonce = await issueNonce(app.redis, node.id)
    ws.send(JSON.stringify({ type: 'challenge', nonce: nonce.nonce, expiresAt: nonce.expiresAt }))

    let authed = false
    const bucket = new RateBucket(config.INFRA_AGENT_WS_BURST, config.INFRA_AGENT_WS_RATE_PER_SECOND)
    // the token proves nothing on its own — drop the socket if the proof never arrives
    const authTimer = setTimeout(() => {
      if (!authed) ws.close(CLOSE.timeout, 'handshake timeout')
    }, config.INFRA_HANDSHAKE_TTL_SECONDS * 1000)

    let alive = true
    const ping = setInterval(() => {
      if (!alive) {
        ws.terminate() // half-open socket: the TCP connection survived a dead peer
        return
      }
      alive = false
      if (ws.readyState === WebSocket.OPEN) ws.ping()
    }, config.INFRA_AGENT_WS_PING_MS)
    ws.on('pong', () => {
      alive = true
    })

    const detach = (): void => {
      clearTimeout(authTimer)
      clearInterval(ping)
      const set = sockets.get(node.id)
      if (set) {
        set.delete(ws)
        if (set.size === 0) {
          sockets.delete(node.id)
          // O7: this process's last socket for the node — the agent may still be heartbeating
          // over HTTP, in which case the next heartbeat marks the link up again
          void markAgentLink(node, 'down', 'socket')
          void sub.unsubscribe(PUSH_CHANNEL(node.id)).catch(() => {})
          void app.redis.del(PRESENCE_KEY(node.id)).catch(() => {})
        }
      }
    }
    ws.on('close', detach)
    ws.on('error', detach)

    ws.on('message', (data: Buffer) => {
      void onMessage(data).catch((err) =>
        log.warn({ err: (err as Error).message, nodeId: node.id }, 'agent ws frame failed'),
      )
    })

    async function onMessage(data: Buffer): Promise<void> {
      if (!bucket.take(Date.now())) {
        log.warn({ nodeId: node.id }, 'agent ws rate limit exceeded')
        ws.close(CLOSE.rateLimited, 'rate limit exceeded')
        return
      }
      let frame: { type?: string; [k: string]: unknown }
      try {
        frame = JSON.parse(data.toString('utf8')) as typeof frame
      } catch {
        return
      }

      if (!authed) {
        if (frame.type !== 'auth' || typeof frame.signature !== 'string') return
        const result = await verifyHandshake(app.redis, node.workspaceId, node.id, frame.signature, ip)
        if (!result.ok) {
          ws.close(CLOSE.forbidden, result.reason ?? 'auth failed')
          return
        }
        authed = true
        clearTimeout(authTimer)

        let set = sockets.get(node.id)
        if (!set) {
          set = new Set()
          sockets.set(node.id, set)
          await sub.subscribe(PUSH_CHANNEL(node.id))
          void markAgentLink(node, 'up', 'socket')
        }
        set.add(ws)
        await touchPresence()
        ws.send(
          JSON.stringify({
            type: 'ready',
            nodeId: node.id,
            intervalSeconds: config.INFRA_AGENT_INTERVAL_SECONDS,
            credentialExpiresAt: result.credential ? isoTimestamp(result.credential.expiresAt) : undefined,
          }),
        )
        return
      }

      await touchPresence()
      switch (frame.type) {
        case 'ingest':
          await onIngest(frame)
          return
        case 'result':
          await onResult(frame)
          return
        case 'logs':
          await onLogs(frame)
          return
        case 'output':
          await onOutput(frame)
          return
        case 'terminal':
          await onTerminal(frame)
          return
        default:
          return
      }
    }

    /**
     * P6: pty output on its way back to a browser. The session→node binding is
     * checked before anything is relayed — an agent must not be able to write
     * into another host's terminal by guessing a session id.
     */
    async function onTerminal(frame: Record<string, unknown>): Promise<void> {
      const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null
      if (!sessionId) return
      const bound = await app.redis.get(TERM_NODE_KEY(sessionId))
      if (bound !== node.id) return
      const op = frame.op === 'exit' ? 'exit' : 'data'
      const payload =
        op === 'exit'
          ? { op, code: typeof frame.code === 'number' ? frame.code : null }
          : { op, data: typeof frame.data === 'string' ? frame.data : '' }
      await app.redis.publish(TERM_OUT_CHANNEL(sessionId), JSON.stringify(payload))
    }

    /**
     * Presence doubles as the heartbeat freshness signal for `effectiveStatus`, but the
     * node row is only written on `ingest` — a socket that is open but silent should not
     * keep a node reading `online`.
     */
    const touchPresence = async (): Promise<void> => {
      await app.redis
        .set(PRESENCE_KEY(node.id), '1', 'PX', config.INFRA_HEARTBEAT_TIMEOUT_MS)
        .catch(() => {})
    }

    async function onIngest(frame: Record<string, unknown>): Promise<void> {
      const body = agentIngestSchema.parse(frame.payload ?? frame)
      // heartbeat before metrics — see the HTTP ingest route for why the order matters
      await applyHeartbeat(node, body.status, body.containers as ContainerStat[], body.agentVersion, body.host, body.processes)
      await writeNodeMetrics(node, body.metrics).catch((err) =>
        log.warn({ err: (err as Error).message, nodeId: node.id }, 'node metric write dropped'),
      )
      // PLAN_7 T1 — same best-effort collector report as the HTTP ingest route
      if (body.collectors) {
        await recordCollectorReport(node, body.collectors).catch((err) =>
          log.warn({ err: (err as Error).message, nodeId: node.id }, 'collector report dropped'),
        )
      }
    }

    async function onResult(frame: Record<string, unknown>): Promise<void> {
      const commandId = typeof frame.commandId === 'string' ? frame.commandId : null
      if (!commandId) return
      const body = commandResultSchema.parse(frame.result ?? frame)
      // recordCommandResult persists, audits, and publishes to node-commands itself
      const { duplicate } = await recordCommandResult(app.redis, node.id, commandId, body)
      // ack so the agent can drop the command from its retry queue
      ws.send(JSON.stringify({ type: 'result-ack', commandId, duplicate }))
    }

    /** live run-script output (agent ≥ 2.8.0); same checks as the HTTP door */
    async function onOutput(frame: Record<string, unknown>): Promise<void> {
      const commandId = typeof frame.commandId === 'string' ? frame.commandId : null
      if (!commandId) return
      const body = commandOutputSchema.parse(frame)
      await appendCommandOutput(app.redis, node.id, commandId, body.lines).catch(() => undefined)
    }

    async function onLogs(frame: Record<string, unknown>): Promise<void> {
      const body = agentLogsSchema.parse(frame.payload ?? frame)
      const meta = await loadLogRequest(app.redis, body.requestId)
      if (!meta || meta.nodeId !== node.id) return
      const channel = `node-logs:${body.requestId}`
      for (const line of body.lines) await publishRealtimeEvent(app.redis, channel, { line }, 'log')
      if (body.eof) await publishRealtimeEvent(app.redis, channel, { eof: true }, 'eof')
    }

    // Backpressure: a socket that stops draining is dropped rather than buffered into
    // the heap. The agent reconnects and re-polls; unbounded bufferedAmount is how a
    // single wedged node takes the plane down.
    const backpressure = setInterval(() => {
      if (ws.bufferedAmount > config.INFRA_AGENT_WS_MAX_BUFFER_BYTES) {
        log.warn({ nodeId: node.id, buffered: ws.bufferedAmount }, 'agent ws backpressure, closing')
        ws.close(CLOSE.backpressure, 'backpressure')
      }
    }, 1000)
    ws.on('close', () => clearInterval(backpressure))
  }
}
