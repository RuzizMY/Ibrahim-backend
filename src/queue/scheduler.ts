import type { Redis } from 'ioredis'
import type { Logger } from 'pino'
import { releaseLock, renewLock } from './lock.js'

const DEFAULT_LOCK_KEY = 'ibrahim:scheduler:leader'
const LOCK_TTL_MS = 15_000
const RENEW_EVERY_MS = 5_000

/**
 * Single-leader scheduler (§2.1): Redis SET NX lock with renewal; standby nodes
 * keep retrying so failover is automatic. `onLead` is called once per leadership
 * acquisition and should reconcile repeatable jobs from the DB (source of truth).
 */
export function startSchedulerLeader(
  redis: Redis,
  log: Logger,
  onLead: () => Promise<void>,
  opts: { lockKey?: string } = {},
): { stop: () => Promise<void>; isLeader: () => boolean } {
  const LOCK_KEY = opts.lockKey ?? DEFAULT_LOCK_KEY
  const nodeId = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  let leader = false
  let stopped = false

  const tick = async () => {
    if (stopped) return
    try {
      if (!leader) {
        const acquired = await redis.set(LOCK_KEY, nodeId, 'PX', LOCK_TTL_MS, 'NX')
        if (acquired) {
          leader = true
          log.info({ nodeId }, 'scheduler: acquired leadership')
          await onLead()
        }
      } else {
        // one atomic compare-and-pexpire: a GET then PEXPIRE could extend a lock
        // another node took in between
        if (!(await renewLock(redis, LOCK_KEY, nodeId, LOCK_TTL_MS))) {
          leader = false
          log.warn({ nodeId }, 'scheduler: lost leadership')
        }
      }
    } catch (err) {
      log.error({ err }, 'scheduler: leader tick failed')
    }
  }

  const interval = setInterval(tick, RENEW_EVERY_MS)
  void tick()

  return {
    isLeader: () => leader && !stopped,
    // compare-and-del: only release the lock if this node still owns it
    stop: async () => {
      stopped = true
      clearInterval(interval)
      if (!leader) return
      leader = false
      await releaseLock(redis, LOCK_KEY, nodeId).catch((err: Error) =>
        log.warn({ err: err.message }, 'scheduler: lock release failed'),
      )
    },
  }
}
