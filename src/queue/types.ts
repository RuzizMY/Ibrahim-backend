/** Typed job payload contracts. Every payload carries meta for trace propagation (§21). */

export interface JobMeta {
  workspaceId: string
  requestId?: string
  enqueuedAt: string
}

export interface QueuePayloads {
  'workflow-runs': {
    meta: JobMeta
    workflowId: string
    /** absent on scheduler-produced jobs — the runner creates the run row itself */
    runId?: string
    trigger: string
    dryRun?: boolean
    ctx?: unknown
    /** workflow-level retry counter (§8.3) — queue-level retries stay off */
    attempt?: number
    /**
     * WORKFLOW_DAG W1 resume: seed this run with the successful task outputs of
     * `retryOfRunId`, re-running only `fromTaskId` (or every task that did not
     * succeed) and its descendants.
     */
    retryOfRunId?: string
    fromTaskId?: string
  }
  /**
   * WORKFLOW_DAG W3: retention sweep for spilled task outputs. One job IS the
   * sweep (a bounded batch of expired datasets), not one job per dataset.
   */
  'workflow-dataset-sweep': { meta: JobMeta }
  /**
   * WORKFLOW_DAG W6: one dispatch tick for ONE backfill. The tick re-arms itself
   * while intervals remain, so the pacing is per backfill rather than a global
   * sweep that would have to know every backfill's throttle at once.
   */
  'workflow-backfills': { meta: JobMeta; backfillId: string }
  'alert-evals': {
    meta: JobMeta
    ruleId: string
    /** present on delayed escalation jobs (§9.3) — skips evaluation, fires secondary channels once */
    escalateAlertId?: string
  }
  /** one queue job per RUN — the runner orchestrates the job DAG itself (§12.3) */
  'pipeline-jobs': { meta: JobMeta; runId: string; projectId: string }
  /** K6_TESTING L0 — one job per performance test run; the job holds its slot for the whole test */
  'loadtest-runs': { meta: JobMeta; runId: string }
  /** BURPSUITE Phase 4 — one job per active security run; probes are sequential inside it */
  'pentest-runs': { meta: JobMeta; runId: string }
  /** BURPSUITE Phase 7 — one tick IS the sweep: every scheduled scan that is due is started by it */
  'pentest-schedules': { meta: JobMeta }
  deployments: { meta: JobMeta; deploymentId: string }
  'app-installs': { meta: JobMeta; installId: string }
  /**
   * Apache Fineract delivery tick. The job scans installed apache-fineract
   * staging apps, claims queued stream_events, calls the configured Fineract API,
   * and settles each row.
   */
  'fineract-streams': { meta: JobMeta; installId?: string; batchSize?: number }
  notifications: {
    meta: JobMeta
    channelSourceId: string
    /** null for `warn` (O4) — a warning has no alert instance */
    alertId: string | null
    ruleId: string
    kind: 'fire' | 'escalate' | 'resolve' | 'warn'
    /** `warn` only: the measured value and the warning threshold it crossed */
    value?: number
    threshold?: number
    /** channel template override — null uses the default alert message */
    template?: string | null
    /** 1-based; retried up to 3 attempts with exponential backoff (§9.3) */
    attempt: number
    /** X-Ibrahim-Delivery — minted on attempt 1, carried through retries so receivers dedupe */
    deliveryId?: string
  }
  'health-checks': { meta: JobMeta; dataSourceId: string }
  /** plan 15: per-service metric scrape (prometheus | elasticsearch driver) */
  'metric-scrapes': { meta: JobMeta; serviceId: string }
  'machine-actions': { meta: JobMeta; historyId: string; actionIndex: number }
  /** plan 16: periodic sweep marking nodes offline past the heartbeat timeout */
  'infra-node-sweep': { meta: JobMeta }
  /** DATADOG_IMPLT_2 O5: advance running agent rollouts and settle in-flight upgrades */
  'agent-rollout-ticks': { meta: JobMeta }
  /** docs/BARE_HOST.md BK: start due backups, settle finished runs and restores */
  'backup-ticks': { meta: JobMeta }
  'server-setup-ticks': { meta: JobMeta }
  /**
   * PLAN_2 P4: two shapes on one queue — `{ policyId }` is an evaluation tick for
   * a metric-triggered policy, `{ policyId, nodeId }` executes it on that host.
   */
  'remediation-runs': {
    meta: JobMeta
    policyId: string
    nodeId?: string
    /** what set it off: { kind: 'alert' | 'metric' | 'schedule' | 'manual', ... } */
    trigger?: Record<string, unknown>
    /** force shadow mode for one run even when the policy is live */
    dryRunOverride?: boolean
  }
  /** PLAN_2 P5: one fleet tick — the controller walks every node with shedding enabled */
  'shedding-ticks': { meta: JobMeta }
  /**
   * PLAN_5 K0/K1: one fleet tick on a shared queue. `health` probes every cluster's
   * API server; `cache` refreshes the resource cache by polling (watch is deferred
   * to a dedicated worker — see PLAN_5_IMPLT §8).
   */
  'k8s-sync': { meta: JobMeta; task: 'health' | 'cache' }
  /**
   * PLAN_6 A5/A6: one fleet tick per task. `domains` walks every domain due a
   * DNS/certificate check; `metrics` (A6) samples each app's runtime gauges into
   * the shared metric datastream. One job for the fleet, not one per row — a slow
   * resolver or an unreachable cluster then costs the sweep, never the queue.
   * Absent task = `domains`, so schedulers written before A6 keep working.
   */
  'app-domain-checks': { meta: JobMeta; task?: 'domains' | 'metrics' }
  /**
   * docs/CI_GAPS.md B6 — PR preview environments. `deploy` / `remove` act on one
   * `app_previews` row; `sweep` is the repeatable expiry pass.
   */
  'app-previews': { meta: JobMeta; task: 'deploy' | 'remove' | 'sweep'; previewId?: string; reason?: string }
  /**
   * PLAN_7 T0: one bulk-write of already-normalized telemetry documents. The HTTP
   * ingest path normalizes and enqueues; this job is the only thing that talks to
   * Elasticsearch, so an ES outage is a queue backlog rather than a 5xx at the door.
   */
  'telemetry-ingest': {
    meta: JobMeta
    signal: 'logs' | 'traces' | 'metrics'
    docs: unknown[]
    /** DATADOG_IMPLT_2 O3b: the log retention tier stream, chosen at accept time; absent = default */
    stream?: string
  }
  /**
   * PLAN_7 T4: one drain of the service-discovery window. The job IS the sweep for
   * the whole fleet — the window is a single Redis key every workspace's ingest
   * writes into, so a per-workspace job would only race it.
   */
  'telemetry-discovery': { meta: JobMeta }
  /**
   * docs/ANALYTICS.md R0: one bulk-write of already-scrubbed RUM documents into
   * `ibrahim-rum`. Same shape of reasoning as telemetry-ingest: an ES outage is a backlog,
   * never a 5xx at the browser.
   */
  'rum-ingest': { meta: JobMeta; docs: unknown[] }
  /**
   * PLAN_9 N4/N5: two shapes on one queue. `index` is one documentation pass for
   * ONE workspace (per workspace, not per document — the chunk-level hash check
   * makes a full pass cheap when nothing moved, and per-document jobs would each
   * pay a model resolve). `retention` (N5) is one fleet-wide purge sweep; absent
   * task = `index`.
   */
  'assistant-jobs': { meta: JobMeta; task?: 'index' | 'retention' | 'reindex' }
  /**
   * PLAN_10 Phase 5: one fleet tick of the SLA breach sweep. The job IS the
   * sweep — it stamps each breached clock once, so retries and overlapping
   * ticks cannot double-fire `sla.breached` workflows.
   */
  'support-sla-sweep': { meta: JobMeta }
  /**
   * PLAN_10 Phase 8: support housekeeping that is not the per-minute SLA tick.
   * Its own queue rather than a `task` field on the sweep above, because the two
   * run at wildly different cadences and a retention pass must never be delayed
   * behind a minute-by-minute backlog.
   */
  'support-jobs': { meta: JobMeta; task: 'retention' }
  /**
   * P1 platform retention: one fleet sweep of the append-only platform tables
   * and terminal run history, in bounded batches (src/modules/retention).
   */
  'platform-retention': { meta: JobMeta }
  /** docs/ANALYTICS.md R4 §7.7 — deletes session replay folders past RUM_REPLAY_RETENTION_DAYS */
  'rum-replay-sweep': { meta: JobMeta }
  /**
   * P1 analytics beacon: one drain of the Redis pageview buffer into a
   * multi-row INSERT. The beacon route only LPUSHes, so a pageview never
   * waits on Postgres.
   */
  'analytics-beacons': { meta: JobMeta }
  /**
   * TRACKER_SYNC.md §9 — one queue, two lanes by job priority: a `push` (a case
   * change going out) always runs before `inbound` work, so a big reconcile sweep
   * can never starve a status push.
   */
  'tracker-sync':
    | {
        meta: JobMeta
        kind: 'push'
        caseId: string
        change:
          | { type: 'status'; status: string }
          | { type: 'priority'; priority: string }
          | { type: 'note'; messageId: string }
      }
    | {
        /** TRACKER_SYNC §6.3 — an alert rule's incident: open records, or comment on the ones it has */
        meta: JobMeta
        kind: 'incident'
        caseId: string
        event: 'opened' | 'refired' | 'resolved'
        ruleName: string
        value: number
        threshold: number
        note?: string
        /** `opened` only: where the rule wants a record */
        trackers: Array<{ connectorId: string; target?: Record<string, unknown> }>
      }
    | {
        meta: JobMeta
        kind: 'inbound'
        connectorId: string
        events: Array<{ kind: string; remoteId: string; commentId?: string; actorId: string | null; eventId: string }>
      }
  /** one fleet tick: each tracker connector is reconciled when its own `pollMinutes` is due */
  'tracker-reconcile': { meta: JobMeta }
  'system-test': { meta: JobMeta; echo: string }
}

export type QueueName = keyof QueuePayloads

export const QUEUE_NAMES: QueueName[] = [
  'workflow-runs',
  'workflow-dataset-sweep',
  'workflow-backfills',
  'alert-evals',
  'pipeline-jobs',
  'loadtest-runs',
  'pentest-runs',
  'pentest-schedules',
  'deployments',
  'app-installs',
  'fineract-streams',
  'notifications',
  'health-checks',
  'metric-scrapes',
  'machine-actions',
  'infra-node-sweep',
  'agent-rollout-ticks',
  'backup-ticks',
  'server-setup-ticks',
  'remediation-runs',
  'shedding-ticks',
  'k8s-sync',
  'app-domain-checks',
  'app-previews',
  'telemetry-ingest',
  'telemetry-discovery',
  'rum-ingest',
  'rum-replay-sweep',
  'assistant-jobs',
  'support-sla-sweep',
  'support-jobs',
  'platform-retention',
  'analytics-beacons',
  'tracker-sync',
  'tracker-reconcile',
  'system-test',
]
