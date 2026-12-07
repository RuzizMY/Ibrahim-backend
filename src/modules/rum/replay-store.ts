import { pino } from 'pino'
import { config } from '../../config.js'
import { deleteObject, listObjectKeys, listPrefixes, s3Configured } from '../../lib/storage.js'
import { rumReplaySegments, rumSessionIdsForUser, rumStoreAvailable } from '../../telemetry-store/index.js'

/**
 * docs/ANALYTICS.md R4 §7.5 / §7.7 / §7.8 — where recordings live and how they leave.
 *
 *   rum-replay/<workspaceId>/<appId>/<yyyy-mm-dd>/<sessionId>/<seq>.json.gz
 *
 * Stored exactly as the browser sent it (gzip, or plain JSON for the last segment of a page
 * that could not finish compressing) and NEVER decompressed on the API: the platform does
 * not read what is on somebody's screen. Every segment also writes a `replay_segment` event
 * to `ibrahim-rum`, so listing a recording, the player and erasure need no object-store scan
 * — and a key is always DERIVED from that event, never accepted from a caller.
 */

const log = pino({ name: 'rum-replay', level: config.LOG_LEVEL })

export const REPLAY_ROOT = 'rum-replay/'
export const REPLAY_SESSION_ID = /^[A-Za-z0-9-]{8,64}$/
export const REPLAY_MAX_SEQ = 9_999

export type ReplayEncoding = 'gzip' | 'none'

export const replaySessionPrefix = (p: { workspaceId: string; appId: string; day: string; sessionId: string }): string =>
  `${REPLAY_ROOT}${p.workspaceId}/${p.appId}/${p.day}/${p.sessionId}/`

export const replayObjectKey = (p: {
  workspaceId: string
  appId: string
  day: string
  sessionId: string
  seq: number
  enc: ReplayEncoding
}): string => `${replaySessionPrefix(p)}${String(p.seq).padStart(5, '0')}.json${p.enc === 'gzip' ? '.gz' : ''}`

/**
 * What a segment body must look like before it is stored — a shape check, not a parse: gzip
 * bytes start with the gzip magic, a plain one is a JSON array. Anything else is refused,
 * so the store never holds a file of somebody's choosing under our prefix.
 */
export function segmentBodyOk(body: Buffer, enc: ReplayEncoding): boolean {
  if (!body.length) return false
  if (enc === 'gzip') return body.length > 18 && body[0] === 0x1f && body[1] === 0x8b
  for (const b of body) {
    if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) continue
    return b === 0x5b // '['
  }
  return false
}

const retentionMs = () => config.RUM_REPLAY_RETENTION_DAYS * 86_400_000

/**
 * §7.8 erasure of one subject's recordings: every segment object of the subject's sessions,
 * found from their `replay_segment` events, plus anything left under each session's prefix
 * (a segment whose event never landed). Runs BEFORE the events are deleted, since the events
 * are how the objects are found. Returns how many objects were deleted.
 */
export async function eraseReplays(input: {
  workspaceId: string
  appId?: string
  userId?: string
  sessionId?: string
}): Promise<{ objects: number; sessions: number }> {
  if (!s3Configured() || !rumStoreAvailable()) return { objects: 0, sessions: 0 }
  const sinceMs = Date.now() - retentionMs() - 86_400_000
  const sessionIds = input.sessionId
    ? [input.sessionId]
    : input.userId
      ? await rumSessionIdsForUser({ workspaceId: input.workspaceId, appId: input.appId, userId: input.userId, sinceMs })
      : []
  if (!sessionIds.length) return { objects: 0, sessions: 0 }
  const segments = await rumReplaySegments({ workspaceId: input.workspaceId, appId: input.appId, sessionIds, sinceMs, limit: 10_000 })
  const prefixes = new Set(segments.map((s) => replaySessionPrefix({ workspaceId: input.workspaceId, ...s })))
  let objects = 0
  for (const prefix of prefixes) {
    for (const o of await listObjectKeys(prefix)) {
      await deleteObject(o.key)
      objects++
    }
  }
  return { objects, sessions: prefixes.size }
}

/**
 * §7.7 retention — deletes every day folder older than RUM_REPLAY_RETENTION_DAYS. A bucket
 * lifecycle rule on `rum-replay/` does the same job better where the store has one; this is
 * the floor that holds on every store. Bounded per run; what is left goes next run.
 */
export async function sweepReplays(now = Date.now(), maxObjects = 20_000): Promise<{ deleted: number; folders: number }> {
  if (!s3Configured()) return { deleted: 0, folders: 0 }
  const cutoff = new Date(now - retentionMs()).toISOString().slice(0, 10)
  let deleted = 0
  let folders = 0
  for (const ws of await listPrefixes(REPLAY_ROOT)) {
    for (const app of await listPrefixes(ws)) {
      for (const dayPrefix of await listPrefixes(app)) {
        const day = dayPrefix.slice(app.length).replace(/\/$/, '')
        // a folder whose name is not a day is not ours to judge
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= cutoff) continue
        folders++
        for (const o of await listObjectKeys(dayPrefix, maxObjects - deleted)) {
          await deleteObject(o.key)
          deleted++
        }
        if (deleted >= maxObjects) {
          log.info({ deleted, folders }, 'replay sweep stopped at its per-run bound')
          return { deleted, folders }
        }
      }
    }
  }
  if (deleted) log.info({ deleted, folders, cutoff }, 'replay sweep')
  return { deleted, folders }
}
