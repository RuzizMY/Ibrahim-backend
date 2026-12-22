import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../config.js'
import { createRedis } from '../redis.js'

/**
 * Realtime hub (§20, plan 05): SSE channels over Redis pub/sub with
 * `Last-Event-ID` resume backed by a Redis Stream per channel.
 *
 * Channel naming: `{prefix}` or `{prefix}:{suffix}` — e.g. `alerts:{workspaceId}`,
 * `workflow-run:{id}`, `notifications:{userId}`. Features register a
 * `canSubscribe` authorizer per prefix via registerAuthorizer().
 *
 * WebSocket bridge slot (plan 16): the terminal WS route reuses
 * verifyTicket() + authorize() from this hub for `node-terminal:{sessionId}`;
 * no SSE machinery is involved for bidirectional channels.
 */

export interface RealtimeMessage {
  /** Redis Stream ID (`ms-seq`) — monotonic per channel, used as SSE event id. */
  id: string
  type: string
  /** JSON-encoded payload, written verbatim to the SSE data line. */
  data: string
}

export type Sink = (msg: RealtimeMessage) => void
export interface SubscribeContext {
  userId: string
}
export type CanSubscribe = (channel: string, ctx: SubscribeContext) => boolean | Promise<boolean>

export interface Ticket {
  userId: string
  channels: string[]
}

const STREAM_PREFIX = 'rt:stream:'
const PUB_PREFIX = 'rt:chan:'
/** Resume buffer depth per channel (plan 05: MAXLEN ~1000). */
const RESUME_MAXLEN = 1000

/**
 * PUBLISH + append to the channel's resume stream. Standalone so worker
 * processes can publish with their own Redis connection (no hub instance).
 * XADD first: the auto-generated stream ID becomes the SSE event id, so a
 * message is never seen live without also being replayable.
 */
export async function publishRealtimeEvent(
  redis: Redis,
  channel: string,
  data: unknown,
  type = 'message',
): Promise<string> {
  const json = JSON.stringify(data ?? null)
  const id = (await redis.xadd(
    STREAM_PREFIX + channel,
    'MAXLEN',
    '~',
    RESUME_MAXLEN,
    '*',
    'type',
    type,
    'data',
    json,
  )) as string
  await redis.publish(PUB_PREFIX + channel, JSON.stringify({ id, type, data: json } satisfies RealtimeMessage))
  return id
}

/**
 * Read a channel's resume stream without a hub instance — the mirror of
 * `publishRealtimeEvent`, and for the same reason: a worker, a scheduled job or
 * an assistant tool has a Redis connection and no Fastify instance to reach
 * `app.realtime` through.
 */
export async function replayRealtimeChannel(
  redis: Redis,
  channel: string,
  lastEventId: string,
): Promise<RealtimeMessage[]> {
  const rows = await redis.xrange(STREAM_PREFIX + channel, '(' + lastEventId, '+')
  return rows.map(([id, fields]) => {
    const map: Record<string, string> = {}
    for (let i = 0; i + 1 < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!
    return { id, type: map.type ?? 'message', data: map.data ?? 'null' }
  })
}

/** §20 `notifications` channel — per-user toasts (deploy finished, workflow failed). */
export function notifyUser(redis: Redis, userId: string, payload: unknown): Promise<string> {
  return publishRealtimeEvent(redis, `notifications:${userId}`, payload, 'notification')
}

/** Stream IDs are `ms-seq`; lexicographic compare is wrong (`9-1` vs `10-1`). */
export function isIdAfter(a: string, b: string): boolean {
  const [am = 0, as = 0] = a.split('-').map(Number)
  const [bm = 0, bs = 0] = b.split('-').map(Number)
  return am !== bm ? am > bm : as > bs
}

export class RealtimeHub {
  /** channel → local SSE connections; one Redis SUBSCRIBE per channel per process (§2.1). */
  private sinks = new Map<string, Set<Sink>>()
  private sub: Redis | null = null
  private authorizers = new Map<string, CanSubscribe>()

  constructor(private readonly redis: Redis) {}

  publish(channel: string, data: unknown, type?: string): Promise<string> {
    return publishRealtimeEvent(this.redis, channel, data, type)
  }

  notifyUser(userId: string, payload: unknown): Promise<string> {
    return notifyUser(this.redis, userId, payload)
  }

  /** Each feature registers channel authorization for its prefix (e.g. `workflow-run`). */
  registerAuthorizer(prefix: string, canSubscribe: CanSubscribe): void {
    this.authorizers.set(prefix, canSubscribe)
  }

  /** Unknown prefixes are denied — a channel is subscribable only once its feature registers. */
  async authorize(channel: string, ctx: SubscribeContext): Promise<boolean> {
    const sep = channel.indexOf(':')
    const prefix = sep === -1 ? channel : channel.slice(0, sep)
    const canSubscribe = this.authorizers.get(prefix)
    if (!canSubscribe) return false
    return canSubscribe(channel, ctx)
  }

  private subscriber(): Redis {
    if (!this.sub) {
      this.sub = createRedis('realtime-sub')
      this.sub.on('message', (pubChannel: string, raw: string) => {
        const set = this.sinks.get(pubChannel.slice(PUB_PREFIX.length))
        if (!set?.size) return
        let msg: RealtimeMessage
        try {
          msg = JSON.parse(raw) as RealtimeMessage
        } catch {
          return
        }
        for (const sink of set) sink(msg)
      })
    }
    return this.sub
  }

  /** Attach a local sink; returns detach. Redis SUBSCRIBE only on first sink per channel. */
  async subscribe(channel: string, sink: Sink): Promise<() => Promise<void>> {
    let set = this.sinks.get(channel)
    if (!set) {
      set = new Set()
      this.sinks.set(channel, set)
      await this.subscriber().subscribe(PUB_PREFIX + channel)
    }
    set.add(sink)
    return async () => {
      const current = this.sinks.get(channel)
      if (!current) return
      current.delete(sink)
      if (current.size === 0) {
        this.sinks.delete(channel)
        await this.sub?.unsubscribe(PUB_PREFIX + channel).catch(() => {})
      }
    }
  }

  /** Missed events strictly after lastEventId, oldest first (bounded by RESUME_MAXLEN). */
  replay(channel: string, lastEventId: string): Promise<RealtimeMessage[]> {
    return replayRealtimeChannel(this.redis, channel, lastEventId)
  }

  async close(): Promise<void> {
    this.sinks.clear()
    if (this.sub) {
      this.sub.disconnect()
      this.sub = null
    }
  }

  /** Short-lived HMAC ticket (§20) — lets EventSource/WS clients auth via `?token=`. */
  createTicket(
    userId: string,
    channels: string[],
    ttlSeconds: number = config.REALTIME_TICKET_TTL_SECONDS,
  ): { token: string; expiresAt: string } {
    const exp = Date.now() + ttlSeconds * 1000
    const body = Buffer.from(JSON.stringify({ userId, channels, exp })).toString('base64url')
    const sig = createHmac('sha256', config.COOKIE_SECRET).update(body).digest('base64url')
    return { token: `${body}.${sig}`, expiresAt: new Date(exp).toISOString() }
  }

  verifyTicket(token: string): Ticket | null {
    const dot = token.lastIndexOf('.')
    if (dot === -1) return null
    const body = token.slice(0, dot)
    const expected = createHmac('sha256', config.COOKIE_SECRET).update(body).digest()
    const given = Buffer.from(token.slice(dot + 1), 'base64url')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
        userId?: unknown
        channels?: unknown
        exp?: unknown
      }
      if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null
      if (typeof payload.userId !== 'string' || !Array.isArray(payload.channels)) return null
      if (!payload.channels.every((c): c is string => typeof c === 'string')) return null
      return { userId: payload.userId, channels: payload.channels }
    } catch {
      return null
    }
  }
}
