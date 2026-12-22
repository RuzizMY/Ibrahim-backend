import { config } from '../config.js'
import type { QueueName } from './types.js'

/**
 * Per-queue retry + timeout policy (IMPROVEMENT.md P1 "Most BullMQ queues: 1 attempt,
 * no timeout"). Applied as the queue's `defaultJobOptions` (attempts / backoff) and by
 * `createWorker` (processor timeout). A job that passes its own `attempts` / `backoff`
 * at `add()` time still wins — e.g. telemetry-ingest, machine-actions (5) and
 * tracker-sync (4) keep the values their enqueuers chose.
 *
 * How attempts were chosen:
 *  - 1 attempt for anything that actuates something outside our DB (deploys, CI runs,
 *    load / pentest traffic, remediation steps, DDL installs) — a retry is a second
 *    deploy / burst / restart. Those processors already record failure in Postgres.
 *  - 1 attempt for repeatable ticks and sweeps — the next tick IS the retry, and a
 *    retried tick would overlap the scheduled one.
 *  - 1 attempt for queues whose processors run their own retry loop (workflow-runs:
 *    per-task backoffSeconds; notifications re-enqueue with `attempt + 1`) — a BullMQ
 *    retry on top would multiply deliveries.
 *  - >1 only where a re-run is provably idempotent (machine-actions checks
 *    actionsResult, tracker-sync pushes are upserts) or is pure buffering
 *    (telemetry-ingest), and as a crash backstop for notifications.
 *
 * timeoutMs: wall-clock cap for one processor call; 0 disables it. The wrapper can only
 * REJECT — it cannot kill the work — so long-running actuators whose own runners
 * enforce step timeouts (pipelines, deploys, load tests, pentests, workflows) get 0
 * rather than a cap that would free the concurrency slot while the work is still going.
 */
export interface QueuePolicy {
  attempts: number
  /** base delay for exponential backoff between attempts */
  backoffMs?: number
  timeoutMs: number
}

const MIN = 60_000

/** ticks / sweeps: the schedule is the retry */
const TICK: QueuePolicy = { attempts: 1, timeoutMs: 10 * MIN }

/** Partial: a queue missing here gets 1 attempt + WORKER_DEFAULT_TIMEOUT_MS. */
export const QUEUE_POLICIES: Partial<Record<QueueName, QueuePolicy>> = {
  // own per-task retry (backoffSeconds) + never throws; runner owns its time budget
  'workflow-runs': { attempts: 1, timeoutMs: 0 },
  'workflow-dataset-sweep': TICK,
  // a throw mid-loop leaves dispatched runs still `queued` behind the old watermark and
  // dispatchRun has no jobId dedupe, so a retry could start a run twice
  'workflow-backfills': { attempts: 1, timeoutMs: 5 * MIN },
  // repeatable evals: next interval re-evaluates. Escalation jobs share the queue and
  // are guarded by alert status, but never throw (backstop catch) anyway.
  'alert-evals': { attempts: 1, timeoutMs: 2 * MIN },
  // docker DAG with side effects (artifacts, deploy steps); job-level timeouts inside
  'pipeline-jobs': { attempts: 1, timeoutMs: 0 },
  // a retry is a second traffic burst against a customer target
  'loadtest-runs': { attempts: 1, timeoutMs: 0 },
  'pentest-runs': { attempts: 1, timeoutMs: 0 },
  'pentest-schedules': TICK,
  // a retry is a second rollout; watch window holds the slot for minutes
  deployments: { attempts: 1, timeoutMs: 0 },
  // DDL into a customer database; the installer claims by status and records failure
  'app-installs': { attempts: 1, timeoutMs: 15 * MIN },
  'fineract-streams': TICK,
  // processor never throws and re-enqueues itself with attempt+1 (MAX_NOTIFY_ATTEMPTS);
  // BullMQ attempts here only cover a crash/stall path, so keep a small backstop
  notifications: { attempts: 3, backoffMs: 5_000, timeoutMs: 2 * MIN },
  'health-checks': { attempts: 1, timeoutMs: 2 * MIN },
  'metric-scrapes': { attempts: 1, timeoutMs: 2 * MIN },
  // at-least-once + idempotency check on actionsResult; enqueuer passes attempts 5
  'machine-actions': { attempts: 5, backoffMs: 5_000, timeoutMs: 5 * MIN },
  'infra-node-sweep': TICK,
  'agent-rollout-ticks': TICK,
  'backup-ticks': TICK,
  'server-setup-ticks': TICK,
  // restarts / prunes on customer nodes — never repeat an actuation
  'remediation-runs': { attempts: 1, timeoutMs: 60 * MIN },
  'shedding-ticks': TICK,
  'k8s-sync': TICK,
  'app-domain-checks': TICK,
  // a preview deploy watches a rollout; never retried — a second attempt is a second deploy
  'app-previews': { attempts: 1, timeoutMs: 20 * MIN },
  // enqueuer sets attempts 6 + backoff on every job; this is only the fallback
  'telemetry-ingest': { attempts: config.TELEMETRY_JOB_ATTEMPTS, backoffMs: config.TELEMETRY_JOB_BACKOFF_MS, timeoutMs: 5 * MIN },
  'telemetry-discovery': TICK,
  'rum-ingest': { attempts: config.TELEMETRY_JOB_ATTEMPTS, backoffMs: config.TELEMETRY_JOB_BACKOFF_MS, timeoutMs: 5 * MIN },
  // index = one workspace's full embedding pass (can be long); retention / reindex ticks
  'assistant-jobs': { attempts: 1, timeoutMs: 60 * MIN },
  'support-sla-sweep': TICK,
  'support-jobs': TICK,
  // enqueuers pass JOB_OPTS (attempts 4, 15 s backoff); fallback matches
  'tracker-sync': { attempts: 4, backoffMs: 15_000, timeoutMs: 5 * MIN },
  'tracker-reconcile': TICK,
  'platform-retention': TICK,
  'rum-replay-sweep': TICK,
  'system-test': { attempts: 3, backoffMs: 1_000, timeoutMs: 1 * MIN },
}

export function queuePolicy(name: QueueName): QueuePolicy {
  return QUEUE_POLICIES[name] ?? { attempts: 1, timeoutMs: config.WORKER_DEFAULT_TIMEOUT_MS }
}

/** Default job options for a queue: retention + attempts/backoff from its policy. */
export function policyJobOptions(name: QueueName): { attempts: number; backoff?: { type: 'exponential'; delay: number } } {
  const p = queuePolicy(name)
  return {
    attempts: p.attempts,
    ...(p.attempts > 1 && p.backoffMs ? { backoff: { type: 'exponential' as const, delay: p.backoffMs } } : {}),
  }
}
