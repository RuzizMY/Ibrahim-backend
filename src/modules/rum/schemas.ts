import { z } from 'zod'

/**
 * docs/ANALYTICS.md §7.1 — what a browser may send to `POST /rum/v1/events`.
 *
 * The batch carries the session once; each event carries what is specific to it. Tenant
 * and application are NOT in here — they come from the key. Limits are the §5.2 ones:
 * ≤ 200 events, and the route's body limit is 64 KB (the `sendBeacon` ceiling).
 *
 * Events that do not parse are dropped one by one and counted, never the whole batch: a
 * newer SDK sending a field this server does not know must not lose the session.
 * `replay_segment` is not accepted here — replay has its own route (R4).
 */

/**
 * `view_end` (R1): the leave of a view, carrying `view.duration_ms`. A separate event, so the
 * `page_view` keeps the START time — sending one event at leave would put a ten-minute view
 * outside the clock-skew window and replace its time with the receive time.
 */
export const RUM_EVENT_TYPES = ['page_view', 'view_end', 'action', 'error', 'vital', 'resource', 'identify', 'session_end'] as const
export type RumEventType = (typeof RUM_EVENT_TYPES)[number]

export const RUM_MAX_EVENTS = 200
export const RUM_BODY_MAX_BYTES = 64 * 1024

const str = (max: number) => z.string().max(max)
/** ms since epoch, or an ISO instant */
const instant = z.union([z.number().finite().nonnegative(), z.string().max(40)])

export const rumEventSchema = z.object({
  /** client UUID (v7 from the SDK); the dedup key */
  id: z.string().min(8).max(64).regex(/^[A-Za-z0-9-]+$/),
  type: z.enum(RUM_EVENT_TYPES),
  ts: instant,
  /** custom name for `action` */
  name: str(128).optional(),
  page: z
    .object({
      url: str(4096).optional(),
      /** SPA route pattern (`/orders/:id`), when the app's router knows it */
      route: str(256).optional(),
      referrer: str(4096).optional(),
    })
    .optional(),
  view: z.object({ duration_ms: z.number().finite().nonnegative().max(86_400_000) }).optional(),
  action: z.object({ target: str(1024) }).optional(),
  error: z
    .object({
      message: str(4096),
      type: str(128).optional(),
      stack: str(32_768).optional(),
      source: z.enum(['error', 'unhandledrejection', 'console', 'custom']).optional(),
    })
    .optional(),
  vital: z
    .object({
      name: z.enum(['LCP', 'INP', 'CLS', 'TTFB', 'FCP', 'FID']),
      value: z.number().finite().nonnegative(),
      rating: z.enum(['good', 'needs-improvement', 'poor']).optional(),
    })
    .optional(),
  resource: z
    .object({
      url: str(4096),
      method: str(16).optional(),
      status: z.number().int().min(0).max(999).optional(),
      duration_ms: z.number().finite().nonnegative().max(3_600_000),
      kind: z.enum(['fetch', 'xhr', 'script', 'css', 'img', 'other']).optional(),
    })
    .optional(),
  trace: z
    .object({
      id: z.string().regex(/^[0-9a-f]{32}$/i),
      span_id: z.string().regex(/^[0-9a-f]{16}$/i).optional(),
    })
    .optional(),
  /** stamped by the SDK on every event after `identify()` */
  user: z.object({ id: str(128) }).optional(),
  props: z.record(z.unknown()).optional(),
})
export type RumEventInput = z.infer<typeof rumEventSchema>

export const rumBatchSchema = z.object({
  session: z.object({
    id: z.string().min(8).max(64).regex(/^[A-Za-z0-9-]+$/),
    /** R4 — this session is being recorded (rum-replay.js is running); lets the list filter on it */
    replay: z.boolean().optional(),
  }),
  app: z
    .object({
      env: str(64).optional(),
      version: str(128).optional(),
    })
    .optional(),
  context: z
    .object({
      /** navigator.webdriver — the headless signal (§5.2) */
      webdriver: z.boolean().optional(),
    })
    .optional(),
  /** validated per event, see `normalizeBatch` */
  events: z.array(z.unknown()).max(RUM_MAX_EVENTS),
})
export type RumBatchInput = z.infer<typeof rumBatchSchema>

/** The stored document (§7.1). `_id` is lifted out by the writer. */
export interface RumDocument {
  _id: string
  '@timestamp': string
  received_at: string
  ts_client: string | null
  clock_skewed?: true
  workspaceId: string
  app: { id: string; env?: string; version?: string }
  /** `replay_segment` is written by the replay ingest only — never accepted from a batch */
  event: { id: string; type: RumEventType | 'replay_segment'; name?: string }
  session: { id: string; replay: boolean }
  user?: { id: string }
  page?: { path?: string; route?: string; query?: string; referrer?: string }
  view?: { duration_ms: number }
  action?: { target: string }
  error?: { message: string; group: string; type?: string; stack?: string; source?: string }
  vital?: { name: string; value: number; rating?: string }
  resource?: { url: string; method?: string; status?: number; duration_ms: number; kind?: string }
  trace?: { id: string }
  /** R4 — one uploaded recording segment; the object key is DERIVED from these, never sent */
  replay?: { seq: number; bytes: number; enc: 'gzip' | 'none'; day: string; final?: true; stopped?: string }
  span?: { id: string }
  device: { type: string }
  browser: { name: string; version?: string }
  os: { name: string }
  geo?: { country: string }
  props?: Record<string, unknown>
}
