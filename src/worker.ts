// first: OpenTelemetry must patch http/fastify/ioredis before anything loads them
import './otel.js'
import { createServer } from 'node:http'
import { parseArgs } from 'node:util'
import { pino } from 'pino'
import type { Job, Worker } from 'bullmq'
import { config } from './config.js'
import { loadPlatformSettings, onPlatformChange, startPlatformSettingsSync } from './lib/platform-settings/index.js'
import { closeDb, pingDb } from './db/index.js'
import { bootstrapTelemetryStore } from './clickhouse/bootstrap.js'
import { closeClickHouse } from './lib/clickhouse.js'
import { recordStoreModes, startClickHouseLagReplay } from './telemetry-store/clickhouse/routing.js'
import { bootstrapEventStore, emitEvent } from './events/index.js'
import { closeAlertEvaluator, processAlertEval } from './modules/alerts/evaluator.js'
import { processAppInstall } from './modules/apps/installer.js'
import { processFineractStreamJob, reconcileFineractSchedulers } from './modules/apps/fineract-runner.js'
import { closeAssistantActions } from './modules/assistant/action-redis.js'
import { closeAssistantIndexer, runIndex } from './modules/assistant/indexer.js'
import { closeAssistantToolRedis } from './modules/assistant/tools.platform.js'
import { runRetentionSweep } from './modules/assistant/retention.js'
import { runReindexSweep } from './modules/assistant/reindex.js'
import { reconcileAssistantSchedulers } from './modules/assistant/scheduling.js'
import { processAlertNotification } from './modules/alerts/notify.js'
import { reconcileAlertSchedulers } from './modules/alerts/scheduling.js'
import { processHealthCheck, reconcileHealthSchedulers } from './modules/data-sources/health.js'
import { closeAllPools } from './modules/data-sources/pools.js'
import { closeDeploymentRunner, processDeployment } from './modules/deployments/runner.js'
import { closePipelineRunner, processPipelineRun } from './modules/pipelines/runner.js'
// PLAN_6 A7 — importing this registers the release gate on the shipped deploy
// handler. The worker is where pipeline deploys run, so without it a gated
// environment would be gated in the API and wide open in the runner.
import './modules/applications/approvals.js'
import { processPreviewJob, reconcilePreviewScheduler } from './modules/applications/previews.js'
import { runDomainCheckTick } from './modules/applications/domains.js'
import { runAppMetricTick } from './modules/applications/metrics.js'
import { reconcileApplicationSchedulers } from './modules/applications/scheduling.js'
import { closeTimeline } from './modules/applications/timeline.js'
import { closeExplain } from './modules/applications/explain.js'
import { closeAppLogs } from './modules/applications/logs.js'
import { closeMachineActions, processMachineAction } from './modules/state-machines/actions.js'
import { processMetricScrape } from './modules/observe/scraper.js'
import { processTelemetryIngest } from './modules/telemetry/queue.js'
import { processRumIngest } from './modules/rum/queue.js'
import { closeTelemetryDiscovery, drainDiscovery } from './modules/telemetry/discovery.js'
import { reconcileTelemetrySchedulers, removeTelemetrySchedulers } from './modules/telemetry/scheduling.js'
import { closeTelemetryTail } from './modules/telemetry/tail.js'
import { reconcileScrapeSchedulers } from './modules/observe/scheduling.js'
import { reconcileInfraSchedulers } from './modules/infra/scheduling.js'
import { tickBackups } from './modules/backups/service.js'
import { tickServerSetup } from './modules/cloud-servers/setup.js'
import { reconcileSupportSchedulers, sweepSlaBreaches } from './modules/support/scheduling.js'
import { reconcileTrackerSchedulers } from './modules/trackers/scheduling.js'
import { processTrackerJob, reconcileAll as reconcileTrackers } from './modules/trackers/sync.js'
import { runSupportRetentionSweep } from './modules/support/settings.js'
import { runPlatformRetentionSweep } from './modules/retention/sweep.js'
import { reconcilePlatformSchedulers } from './modules/retention/scheduling.js'
import { sweepReplays } from './modules/rum/replay-store.js'
import { beaconDrainRedis, closeBeaconDrainRedis, drainPageviews } from './modules/pipelines/beacon-buffer.js'
import { reconcileK8sSchedulers, runK8sTick } from './modules/k8s/scheduling.js'
import { closeK8sSync } from './modules/k8s/watch.js'
import { sweepStaleNodes } from './modules/infra/service.js'
import { expireStaleCommands } from './modules/infra/command-service.js'
import { tickAgentRollouts } from './modules/infra/rollouts.js'
import { closeAgentEvents } from './modules/infra/agent-events.js'
import { reconcilePipelineSchedulers } from './modules/pipelines/scheduling.js'
import { processLoadTestRun } from './modules/loadtests/runner.js'
import { dispatchPentestJob } from './modules/pentest/providers/orchestrator.js'
import './modules/pentest/providers/index.js' // registers external engine implementations (Nuclei)
import { reconcilePentestSchedulers, sweepSchedules } from './modules/pentest/schedules.js'
import { closeRemediationEngine } from './modules/remediation/engine.js'
import { processRemediationRun } from './modules/remediation/runner.js'
import { reconcileRemediationSchedulers } from './modules/remediation/scheduling.js'
import { closeSheddingController, runSheddingTick } from './modules/shedding/controller.js'
import { reconcileSheddingSchedulers } from './modules/shedding/scheduling.js'
import { closeActionRedis } from './modules/workflows/actions.js'
import { reconcileBackfills, tickBackfill } from './modules/workflows/backfills.js'
import { sweepExpiredDatasets } from './modules/workflows/dataref.js'
import { closeSubworkflowTask } from './modules/workflows/tasks/subworkflow.js'
import { closeNodeExecutor } from './modules/workflows/executors/node.js'
import { closeWorkflowRunner, processWorkflowRun } from './modules/workflows/runner.js'
import { reconcileWorkflowSchedulers } from './modules/workflows/scheduling.js'
import { createWorker, closeQueues } from './queue/index.js'
import { installGracefulShutdown, installProcessErrorHandlers } from './lib/shutdown.js'
import { startSchedulerLeader } from './queue/scheduler.js'
import { closeSweepLocks, lockedSweep } from './queue/lock.js'
import { startFailedSetMonitor } from './queue/failed-monitor.js'
import type { QueuePayloads } from './queue/types.js'
import { createRedis } from './redis.js'
import { logOptions } from './lib/observability.js'
import { disabledModules, isModuleEnabled as on } from './lib/enabled-modules.js'

const log = pino({ name: 'worker', level: config.LOG_LEVEL, ...logOptions() })
installProcessErrorHandlers(log)

const { values } = parseArgs({
  options: {
    role: { type: 'string', default: 'all' },
    // roles this process leaves to another one, comma-separated. `--exclude telemetry` is
    // how the Go telemetry worker (ibrahim-ingest-go/cmd/worker) takes that role over
    // while everything else stays here.
    exclude: { type: 'string', default: process.env.WORKER_EXCLUDE_ROLES ?? '' },
  },
})
const role = values.role as string
const ROLES = ['scheduler', 'workflow', 'alert', 'pipeline', 'deploy', 'apps', 'observe', 'remediation', 'k8s', 'telemetry', 'assistant', 'all'] as const
if (!ROLES.includes(role as (typeof ROLES)[number])) {
  log.error({ role, allowed: ROLES }, 'unknown --role')
  process.exit(1)
}
const excluded = new Set(
  (values.exclude as string)
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean),
)
for (const r of excluded) {
  if (r === 'all' || !ROLES.includes(r as (typeof ROLES)[number])) {
    log.error({ exclude: r, allowed: ROLES.filter((x) => x !== 'all') }, 'unknown --exclude role')
    process.exit(1)
  }
}
const has = (r: string) => (role === 'all' || role === r) && !excluded.has(r)

// docs/PLATFORM_SETTINGS.md P0 — database settings overlaid onto config before any
// worker starts (worker concurrency reads them), then kept in step
await loadPlatformSettings(log)
const platformSync = startPlatformSettingsSync(log)

await bootstrapEventStore()

await bootstrapTelemetryStore()
// docs/CLICKHOUSE.md §6.4: replays dual-write batches ClickHouse missed; a no-op while every signal is `es`
startClickHouseLagReplay()

const workers: Worker[] = []
let scheduler: { stop: () => Promise<void> } | null = null
const schedulerRedis = has('scheduler') ? createRedis('scheduler') : null
// P1: failed-set monitor — every replica runs the timer, a Redis lock picks one per pass
const monitorRedis = createRedis('queue-monitor')
const failedMonitor = startFailedSetMonitor(monitorRedis, log)
// docs/CLICKHOUSE.md §2.2: when each signal started dual-writing, for GET /telemetry/store
await recordStoreModes(monitorRedis)

// system-test processor proves the queue → worker → event-store path end to end
workers.push(
  createWorker('system-test', async (job) => {
    emitEvent({
      workspaceId: job.data.meta.workspaceId,
      kind: 'system.test',
      resourceType: 'system',
      resourceId: job.id ?? 'unknown',
      payload: { echo: job.data.echo },
    })
    return { echoed: job.data.echo }
  }),
)

// connector health checks (plan 02, §5.2) ride along on every role — cheap,
// and status freshness shouldn't depend on which worker roles are deployed
workers.push(createWorker('health-checks', processHealthCheck))

// PLAN_10 Phase 5: SLA breach sweep — stamps each breached clock once, fires
// sla.breached workflows. Cheap bounded scan, rides on every role like the
// node sweep so breach detection never depends on which roles are deployed.
// P1: lockedSweep — concurrency 1 is per process; the Redis lock makes it per fleet.
// ENABLED_MODULES: every module-owned worker below is gated on its module; the cross-cutting
// ones (health checks, retention, beacons, node sweep, telemetry, notifications) are not.
if (on('support')) workers.push(createWorker('support-sla-sweep', lockedSweep('support-sla-sweep', async () => sweepSlaBreaches()), { concurrency: 1 }))

// PLAN_10 Phase 8: support retention. Runs far less often than the SLA tick and
// deletes rather than stamps, so it gets its own queue — a purge must never be
// stuck behind a minute-by-minute backlog.
if (on('support')) workers.push(createWorker('support-jobs', lockedSweep('support-jobs', async () => runSupportRetentionSweep()), { concurrency: 1 }))

// P1: platform Postgres retention (bounded-batch deletes) and the analytics beacon
// drain (Redis pageview buffer → multi-row INSERT). Fleet-wide, one at a time.
workers.push(createWorker('platform-retention', lockedSweep('platform-retention', async () => runPlatformRetentionSweep()), { concurrency: 1 }))
// docs/ANALYTICS.md R4 — session replay retention in object storage
workers.push(createWorker('rum-replay-sweep', lockedSweep('rum-replay-sweep', async () => sweepReplays()), { concurrency: 1 }))
workers.push(createWorker('analytics-beacons', lockedSweep('analytics-beacons', async () => drainPageviews(beaconDrainRedis())), { concurrency: 1 }))

// TRACKER_SYNC.md §7 — outbound pushes + inbound events on one queue (pushes carry the
// higher job priority), and the reconcile tick. On every role: whether a case change
// reaches Jira must not depend on which roles are deployed. Their own Redis
// connection: the inbound handler fans out to workflows.
let trackerRedis: ReturnType<typeof createRedis> | null = null
if (on('support')) {
  workers.push(
    createWorker('tracker-sync', async (job) => processTrackerJob((trackerRedis ??= createRedis('tracker-sync')), job.data), { concurrency: 4 }),
  )
  workers.push(
    createWorker(
      'tracker-reconcile',
      lockedSweep('tracker-reconcile', async () => reconcileTrackers((trackerRedis ??= createRedis('tracker-sync')))),
      { concurrency: 1 },
    ),
  )
}

// plan 16: heartbeat-timeout sweep — cheap single-row update, rides on every role
workers.push(
  createWorker(
    'infra-node-sweep',
    lockedSweep('infra-node-sweep', async () => {
      const offlined = await sweepStaleNodes()
      // PLAN_2 P0: a node that dies mid-command must never leave the command
      // `dispatched` forever — expiry + grace settles it as `timeout`
      const timedOut = await expireStaleCommands()
      return { offlined, timedOut }
    }),
  ),
)

// DATADOG_IMPLT_2 O5: agent rollouts. Concurrency 1 and a per-rollout Redis lock — the tick
// issues upgrade commands, and two overlapping ticks must never start one stage twice. Its own
// Redis connection: issueCommand publishes to the agent socket fan-out.
let rolloutRedis: ReturnType<typeof createRedis> | null = null
if (on('fleet')) {
  workers.push(
    createWorker(
      'agent-rollout-ticks',
      async () => tickAgentRollouts((rolloutRedis ??= createRedis('agent-rollouts'))),
      { concurrency: 1 },
    ),
  )
}

// docs/BARE_HOST.md BK: backups. Locked fleet-wide: a due policy is claimed by a conditional
// update anyway, but the settle pass completes uploads and must not run twice at once.
let backupRedis: ReturnType<typeof createRedis> | null = null
if (on('fleet')) {
  workers.push(
    createWorker(
      'backup-ticks',
      lockedSweep('backup-ticks', async () => tickBackups((backupRedis ??= createRedis('backups')))),
      { concurrency: 1 },
    ),
  )
  // docs/BARE_HOST.md C1: one step per node per tick; locked so a step is never sent twice
  workers.push(
    createWorker(
      'server-setup-ticks',
      lockedSweep('server-setup-ticks', async () => tickServerSetup((backupRedis ??= createRedis('backups')))),
      { concurrency: 1 },
    ),
  )
}

if (has('workflow') && on('workflows')) {
  // plan 06: source → transform → action pipeline; per-run isolation (NFR 7.3)
  workers.push(createWorker('workflow-runs', processWorkflowRun, { concurrency: 10 }))
  // plan 13: state machine transition actions — at-least-once, idempotent executors (§17.2)
  workers.push(createWorker('machine-actions', processMachineAction, { concurrency: 10 }))
  // WORKFLOW_DAG W3: spilled-dataset retention. Concurrency 1 — the job IS the
  // sweep, and two overlapping ticks would race the same expired rows.
  workers.push(
    createWorker('workflow-dataset-sweep', lockedSweep('workflow-dataset-sweep', async () => ({ deleted: await sweepExpiredDatasets() })), {
      concurrency: 1,
    }),
  )
  // WORKFLOW_DAG W6: backfill dispatch. Concurrency 1 per worker — the tick is a
  // throttle, and two of them for one backfill would release twice the slice.
  workers.push(createWorker('workflow-backfills', (job) => tickBackfill(job.data.backfillId), { concurrency: 1 }))
}
if (has('alert')) {
  // plan 07: evaluator + notification delivery — needs only DB + query-proxy
  // internals + channel drivers, boots without the api service (NFR 7.3).
  // Notifications stay on without the alerts module: SLO burn and other senders use the queue.
  if (on('alerts')) workers.push(createWorker('alert-evals', processAlertEval, { concurrency: 10 }))
  workers.push(createWorker('notifications', processAlertNotification, { concurrency: 10 }))
}
if (has('pipeline')) {
  // plan 09: Docker job runner — one queue job per run, DAG inside (§12.3)
  if (on('apps')) {
    // PIPELINE_WORKER_CONCURRENCY (was a fixed 5) — follows a change from /settings → Platform live
    const pipelineWorker = createWorker('pipeline-jobs', processPipelineRun, { concurrency: config.PIPELINE_WORKER_CONCURRENCY })
    onPlatformChange('settings', () => {
      if (pipelineWorker.concurrency !== config.PIPELINE_WORKER_CONCURRENCY) {
        log.info({ from: pipelineWorker.concurrency, to: config.PIPELINE_WORKER_CONCURRENCY }, 'pipeline worker concurrency changed')
        pipelineWorker.concurrency = config.PIPELINE_WORKER_CONCURRENCY
      }
    })
    workers.push(pipelineWorker)
  }
  // K6_TESTING L0: load generators are Docker containers too, so they ride the
  // role that already has a Docker host. A job holds its slot for the whole test.
  if (on('testing')) workers.push(createWorker('loadtest-runs', processLoadTestRun, { concurrency: 4 }))
  // BURPSUITE Phase 4: active security runs ride the same role and queue machinery as load
  // tests — both are "this deployment sends traffic at a target somebody approved".
  if (on('security')) workers.push(createWorker('pentest-runs', dispatchPentestJob, { concurrency: 2 }))
  // BURPSUITE Phase 7: scheduled scans. One tick starts everything that is due; it sits beside
  // the runner because a scan it starts with nobody to run it would only queue forever.
  if (on('security')) workers.push(createWorker('pentest-schedules', lockedSweep('pentest-schedules', async () => sweepSchedules()), { concurrency: 1 }))
}
if (has('deploy') && on('apps')) {
  // plan 10: deploy driver runner — health monitoring can hold a slot for the
  // whole watch window, so give it headroom (§13.3)
  workers.push(createWorker('deployments', processDeployment, { concurrency: 5 }))
  // PLAN_6 A5 + A6: DNS/certificate sweep and the app metric sampler, one queue,
  // one task field. Concurrency 1 — each job IS a fleet walk, and two overlapping
  // ticks would race the attempt counters (A5) or double-write a sample (A6).
  workers.push(
    createWorker(
      'app-domain-checks',
      lockedSweep(
        (job: Job<QueuePayloads['app-domain-checks']>) => `app-domain-checks:${job.data.task ?? 'domains'}`,
        async (job: Job<QueuePayloads['app-domain-checks']>) =>
          job.data.task === 'metrics' ? runAppMetricTick() : runDomainCheckTick(),
      ),
      { concurrency: 1 },
    ),
  )
}
if (has('deploy') && on('apps')) {
  // docs/CI_GAPS.md B6 — PR previews: deploy / remove one, plus the 15-minute expiry sweep.
  // A deploy watches a rollout, so a few at a time; they never touch each other's namespace.
  workers.push(createWorker('app-previews', processPreviewJob, { concurrency: 3 }))
}
// `apps` role = the marketplace installer (appsRoutes), which belongs to the `data` module
if (has('apps') && on('data')) {
  // plan 14: app installer — DDL jobs into target SQL sources (§18). Low volume,
  // each job is a short schema-create burst.
  workers.push(createWorker('app-installs', processAppInstall, { concurrency: 3 }))
  // Apache Fineract delivery — one tick scans installed Fineract staging apps
  // and settles queued events. Low concurrency protects the core banking API.
  workers.push(createWorker('fineract-streams', processFineractStreamJob, { concurrency: 1 }))
}
if (has('observe') && on('observe')) {
  // plan 15: metric scraper — prometheus/es drivers → ibrahim-metrics datastream
  workers.push(createWorker('metric-scrapes', processMetricScrape, { concurrency: 10 }))
}
if (has('remediation')) {
  // PLAN_2 P4: policy engine. Low concurrency on purpose — a step list can hold a
  // slot for minutes (wait → verify → escalate), and the thing being throttled is
  // simultaneous actuation across the fleet, not throughput.
  if (on('remediation')) workers.push(createWorker('remediation-runs', processRemediationRun, { concurrency: 4 }))
  // PLAN_2 P5: load-shedding controller. Concurrency 1 — the job IS the fleet
  // walk, and two overlapping ticks would race the per-node dwell timer.
  if (on('fleet')) workers.push(createWorker('shedding-ticks', lockedSweep('shedding-ticks', async () => runSheddingTick()), { concurrency: 1 }))
}
if (has('telemetry')) {
  // PLAN_7 T0: the ONLY writer into ibrahim-logs / ibrahim-traces. Concurrency 20 —
  // each job is one bulk request, so the limit here is ES's bulk queue, not ours, and
  // a shallow pool is how an ingest burst turns into a backlog instead of throughput.
  workers.push(createWorker('telemetry-ingest', processTelemetryIngest, { concurrency: 20 }))
  // T4: the discovery flush. Concurrency 1 — the job IS the drain of one Redis
  // window, and a second one would find it already renamed away.
  workers.push(createWorker('telemetry-discovery', lockedSweep('telemetry-discovery', async () => drainDiscovery()), { concurrency: 1 }))
  // docs/ANALYTICS.md R0: the only writer into ibrahim-rum
  workers.push(createWorker('rum-ingest', processRumIngest, { concurrency: 8 }))
}
if (has('assistant') && on('assistant')) {
  const lockedRetention = lockedSweep('assistant-jobs:retention', async () => runRetentionSweep())
  const lockedReindex = lockedSweep('assistant-jobs:reindex', async () => runReindexSweep())
  // PLAN_9 N4/N5: documentation indexing and the retention sweep, one queue, one
  // task field. Concurrency 1 — an index job IS one workspace's full pass, and two
  // of them would race the same (workspace, path, chunk) upserts while both paying
  // for the embeddings; the retention tick is a fleet walk with the same rule.
  workers.push(
    createWorker(
      'assistant-jobs',
      // P1: retention / reindex are fleet walks → fleet-wide lock (a locked tick is
      // skipped; the next one runs). An index job is NOT locked: skipping it would drop
      // a requested pass, not a redundant one.
      async (job) =>
        job.data.task === 'retention'
          ? lockedRetention()
          : job.data.task === 'reindex'
            ? lockedReindex()
            : runIndex(job.data.meta.workspaceId),
      { concurrency: 1 },
    ),
  )
}
if (has('k8s') && on('kubernetes')) {
  // PLAN_5 K0/K1: cluster health probes + resource-cache polling. Concurrency 1 —
  // the job IS the fleet walk, and two overlapping cache ticks would race the
  // seenAt sweep that turns "not seen this pass" into a delete.
  workers.push(
    createWorker(
      'k8s-sync',
      lockedSweep(
        (job: Job<QueuePayloads['k8s-sync']>) => `k8s-sync:${job.data.task}`,
        async (job: Job<QueuePayloads['k8s-sync']>) => runK8sTick(job.data),
      ),
      { concurrency: 1 },
    ),
  )
}
if (schedulerRedis) {
  scheduler = startSchedulerLeader(schedulerRedis, log, async () => {
    // reconcile repeatable jobs from DB — plan 02 (health checks), plan 06
    // (workflow schedules), plan 07 (alert evals) done; 15 (scrapes) appends here
    // ENABLED_MODULES: a disabled module's schedules are not reconciled. One already in
    // Redis from an earlier boot leaves at most one delayed job behind (BullMQ adds the
    // next repetition only when a worker picks the current one up).
    await reconcileHealthSchedulers()
    if (on('workflows')) {
      await reconcileWorkflowSchedulers()
      // W6: a worker restart mid-backfill would otherwise strand its remaining
      // intervals — the tick job that releases them died with the process
      await reconcileBackfills()
    }
    if (on('alerts')) await reconcileAlertSchedulers()
    if (on('apps')) await reconcilePipelineSchedulers()
    if (on('security')) await reconcilePentestSchedulers()
    if (on('observe')) await reconcileScrapeSchedulers()
    // node sweep (always) + agent rollout ticks (fleet) — the sweep keeps the agent channel honest for every module
    await reconcileInfraSchedulers()
    if (on('remediation')) await reconcileRemediationSchedulers()
    if (on('fleet')) await reconcileSheddingSchedulers()
    if (on('kubernetes')) await reconcileK8sSchedulers()
    if (on('apps')) {
      await reconcileApplicationSchedulers()
      await reconcilePreviewScheduler()
    }
    // the Go telemetry worker flushes discovery on its own timer; a schedule nobody
    // consumes would leave one job waiting in the queue forever
    if (excluded.has('telemetry')) await removeTelemetrySchedulers()
    else await reconcileTelemetrySchedulers()
    if (on('assistant')) await reconcileAssistantSchedulers()
    if (on('support')) {
      await reconcileSupportSchedulers()
      await reconcileTrackerSchedulers()
    }
    if (on('data')) await reconcileFineractSchedulers()
    await reconcilePlatformSchedulers()
  })
}

// own /healthz (NFR 7.3, plan 07): liveness independent of the api service
const healthServer = createServer((req, res) => {
  if (req.url === '/healthz') {
    void pingDb().then((dbUp) => {
      res.writeHead(dbUp ? 200 : 503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: dbUp ? 'ok' : 'degraded', role, db: dbUp }))
    })
    return
  }
  res.writeHead(404).end()
})
healthServer.listen(config.WORKER_HEALTH_PORT, () => {
  log.info({ port: config.WORKER_HEALTH_PORT }, 'worker healthz up')
})

log.info({ role, excluded: [...excluded], disabledModules: disabledModules(), workers: workers.length }, 'worker up')

// no load balancer in front of a worker, so no drain delay: BullMQ's worker.close()
// already lets in-flight jobs finish. A second signal is ignored; a hang hard-exits.
installGracefulShutdown({
  log,
  name: 'worker',
  drainMs: 0,
  close: async () => {
    // awaited: the owner-checked lock release must reach Redis before the disconnect
    await scheduler?.stop()
    schedulerRedis?.disconnect()
    failedMonitor.stop()
    monitorRedis.disconnect()
    healthServer.close()
    await Promise.all(workers.map((w) => w.close()))
    await platformSync.close()
    closeWorkflowRunner()
    closeNodeExecutor()
    closeSubworkflowTask()
    closeActionRedis()
    closeMachineActions()
    closePipelineRunner()
    closeDeploymentRunner()
    closeTimeline()
    // A3 — the classifier and the log reader hold their own worker-side Redis
    // connections, opened lazily the first time a deploy fails
    closeExplain()
    closeAppLogs()
    closeAlertEvaluator()
    closeRemediationEngine()
    closeSheddingController()
    closeK8sSync()
    closeTelemetryTail()
    closeAgentEvents()
    closeTelemetryDiscovery()
    closeAssistantIndexer()
    closeAssistantActions()
    // the assistant's tools run here too (a `support_ai` investigate is a real turn),
    // so the graph cache handle may be open in this process as well
    closeAssistantToolRedis()
    rolloutRedis?.disconnect()
    closeSweepLocks()
    closeBeaconDrainRedis()
    await closeAllPools()
    await closeQueues()
    await closeClickHouse()
    await closeDb()
  },
})
