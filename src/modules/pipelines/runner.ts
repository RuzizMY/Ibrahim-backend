import { hostname } from 'node:os'
import { Transform, Writable, type Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { pipeline as pump } from 'node:stream/promises'
import type Docker from 'dockerode'
import { eq } from 'drizzle-orm'
import type { Job } from 'bullmq'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
// PLAN_6 A2 timeline seam — additive emits only; `timeline.ts` imports nothing
// from this module, so there is no cycle and no control flow depends on it
import { emitForProject, type AppEventPhase } from '../applications/timeline.js'
import { runArchive } from '../../telemetry-store/index.js'
import { maybeAutoRetry } from '../ci-insights/autoretry.js'
import { autoRetriedFrom, publishPrSummary } from '../ci-insights/pr-comments.js'
import type { QueuePayloads } from '../../queue/types.js'
import { createRedis } from '../../redis.js'
import { baselineSummary, gateVerdict, resolveTest, runAndWait, runDigest } from '../loadtests/automation.js'
import { gatePolicySchema, startGate, waitForGate, type GateResult } from '../pentest/gates.js'
import { resolveSecurityTarget } from '../pentest/service.js'
import { notifyUser, publishRealtimeEvent } from '../../realtime/hub.js'
import { vault } from '../../lib/vault.js'
import { writeAudit } from '../../lib/audit.js'
import * as tarStream from 'tar-stream'
import { mintOidcToken, oidcIssuer, oidcRefusal } from './oidc.js'
import { deleteObject, putObject, putStream, s3Configured, signedGetUrl } from '../../lib/storage.js'
import { awaitCommandResult, issueCommand } from '../infra/command-service.js'
import {
  buildPlacedProgram,
  envFile,
  MAX_PROGRAM_BYTES,
  parsePlacedOutput,
  placementApproval,
  placementHash,
  resolvePlacementNode,
  type PlacedStep,
} from './placement.js'
import { recordArtifact, uploadArtifact } from './artifacts.js'
import {
  dependencyCache,
  docker,
  ensureImage,
  execSetup,
  followDockerStream,
  imageUser,
  readFileFromContainer,
  resolveImage,
  stripTarPrefix,
} from './dockerhost.js'
import { contextFilter } from './dockerignore.js'
import { JobDeadline } from './deadline.js'
import { changedFiles, compareBaseFor, pathFilterFor, pathFilterVerdict } from './path-filters.js'
import { describeReason, IMPACTED_FILES_PATH, loadImpactHistory, planImpact, productionFiles, recordChangedFiles } from './test-impact.js'
import {
  attachScript,
  persistScript,
  removeRunWorkspace,
  runWorkspaceFor,
  workspacePrepareScript,
  type RunWorkspace,
} from './workspaces.js'
import { parseHttpTestConfig, runHttpChecks, waitForHealthy } from './httptest.js'
import { describeSummary } from './junit.js'
import { noServices, startJobServices, type RunningServices } from './jobservices.js'
import { createReleaseForRun, type ReleaseRow } from './releases.js'
import { breaches, describeScan, parseScanConfig, recordScanRun, runScan } from './scan.js'
import { signImage, type ReleaseSignature } from './signing.js'
import { parsePublishStaticConfig, publishStaticAssets, staticAssetBaseUrl } from './staticassets.js'
import { collectTestReport, parseTestReportConfig, recordTestRun } from './testreport.js'
import type { GitProviderDriver } from './providers.js'
import {
  matchesPattern,
  SHIPPING_STEPS,
  type BranchRule,
  type JobResources,
  isLibraryRef,
  type PipelineDef,
  type PipelineJob,
  type PipelineStep,
} from './schemas.js'
import { conditionHasStatus, conditionHolds, type ConditionContext } from './conditions.js'
import { expandJobs, groupEnv, type JobGroup, type RunDef, type RunJob } from './fanout.js'
import { acquireBuildSlot, isCorruptLayerCacheError } from './buildlock.js'
import { cacheRefFor, layerCacheEnabled, splitRef } from './layercache.js'
import {
  describeMs,
  LIST_FILES_SCRIPT,
  loadFileTimings,
  parseFileListing,
  parseTestSplitConfig,
  planSplit,
  sliceArchive,
  TEST_FILES_PATH,
} from './testsplit.js'
import {
  PIPELINE_CANCEL_SUPERSEDED,
  pipelineActiveKey,
  pipelineAliveKey,
  pipelineCancelKey,
  requeuePipelineRun,
} from './scheduling.js'
import {
  createRun,
  driverForProject,
  loadProject,
  resolvePipelineDef,
  type CommitRef,
  type PipelineRunRow,
  type ProjectRow,
} from './service.js'

const log = pino({ name: 'pipeline-runner', level: config.LOG_LEVEL })

/**
 * Pipeline runner (§12.3, plan 09 task 4): ephemeral Docker container per job,
 * DAG execution via `needs` (independent jobs run in parallel), log lines
 * `{jobId, stepId, stream, line, t}` streamed to `pipeline-run:{id}` and
 * archived to ES, secrets injected as env and regex-scrubbed from every line
 * before persist/stream (§22.7). Per-run isolation: the processor never throws.
 */

// worker-side singletons — the worker process has no Fastify app decoration
let runnerRedis: Redis | null = null
function redis(): Redis {
  if (!runnerRedis) runnerRedis = createRedis('pipeline-runner')
  return runnerRedis
}

// `docker()` and the image helpers live in dockerhost.ts so job services can
// share them; re-exported here because callers have imported them from the
// runner since plan 09
export { docker, resolveImage } from './dockerhost.js'

export function closePipelineRunner(): void {
  runnerRedis?.disconnect()
  runnerRedis = null
}

// ---- deploy hook (plan 10 slot) ------------------------------------------------

export interface DeployRequest {
  workspaceId: string
  projectId: string
  runId: string
  environment: string
  branch: string | null
  sha: string | null
  /** PLAN_11 §22 — the immutable release this deploy ships; null only if release creation failed */
  releaseId: string | null
  /** registry reference recorded on that release, so the driver never re-derives a tag */
  imageRef: string | null
}
export type DeployHandler = (req: DeployRequest) => Promise<void>
let deployHandler: DeployHandler | null = null
/** Plan 10's deployment manager registers itself here; until then deploy steps log a note. */
export function registerDeployHandler(handler: DeployHandler): void {
  deployHandler = handler
}

// ---- preview hook (docs/CI_GAPS.md B6) -------------------------------------------

/**
 * A green pull-request build asks for its preview here. Applications owns
 * previews and registers the handler; the runner only says "this PR build
 * passed". Awaited before the PR comment is posted, so the comment can already
 * say a preview is on its way — the deploy itself is queued, never run inline.
 */
export type PreviewHandler = (req: { projectId: string; workspaceId: string; runId: string }) => Promise<void>
let previewHandler: PreviewHandler | null = null
export function registerPreviewHandler(handler: PreviewHandler): void {
  previewHandler = handler
}
/** Applications answers whether a project's pull-request builds deploy to a preview instead. */
export type PreviewsEnabled = (projectId: string) => Promise<boolean>
let previewsEnabled: PreviewsEnabled = async () => false
export function registerPreviewsEnabled(fn: PreviewsEnabled): void {
  previewsEnabled = fn
}

/** §13.4 seam: plan 10 injects secret-group values into pipeline run env. */
export type ExtraSecretsProvider = (workspaceId: string, projectId: string) => Promise<Record<string, string>>
let extraSecretsProvider: ExtraSecretsProvider | null = null
export function registerExtraSecretsProvider(provider: ExtraSecretsProvider): void {
  extraSecretsProvider = provider
}

/**
 * PLAN_6 A2 seam: the managed registry mints per-run `REGISTRY_*` credentials.
 * Kept separate from the secret-group provider above because it merges UNDER
 * both of them — a user's own REGISTRY_* project secret must still win (BYO).
 */
export type BaseSecretsProvider = (workspaceId: string, projectId: string) => Promise<Record<string, string>>
let baseSecretsProvider: BaseSecretsProvider | null = null
export function registerBaseSecretsProvider(provider: BaseSecretsProvider): void {
  baseSecretsProvider = provider
}

/**
 * PLAN_6 A2: `with` values are templated so a generated pipeline can name the
 * image it is about to build. `{version}` is the 12-char sha the deploy handler
 * uses for `deployments.version`, so the pushed tag and the pulled tag match.
 */
export function expandStepTemplates(
  value: Record<string, unknown> | undefined,
  vars: { sha: string; branch: string | null },
): Record<string, unknown> | undefined {
  if (!value) return value
  const substitutions: Record<string, string> = {
    '{sha}': vars.sha,
    '{shortSha}': vars.sha.slice(0, 7),
    '{version}': vars.sha.slice(0, 12),
    '{branch}': vars.branch ?? '',
  }
  const expand = (input: string): string =>
    Object.entries(substitutions).reduce((acc, [token, replacement]) => acc.split(token).join(replacement), input)
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      typeof v === 'string' ? expand(v) : Array.isArray(v) ? v.map((item) => (typeof item === 'string' ? expand(item) : item)) : v,
    ]),
  )
}

// ---- log plumbing ----------------------------------------------------------------

interface PipelineLogLine {
  jobId: string
  stepId: string
  stream: 'stdout' | 'stderr' | 'system'
  line: string
  t: string
}

/** §22.7 secret scrub: every log line passes through before persist/stream. */
export function makeMasker(secretValues: string[]): (line: string) => string {
  const significant = secretValues.filter((v) => v.length >= 4)
  if (significant.length === 0) return (line) => line
  const re = new RegExp(significant.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
  return (line) => line.replace(re, '***')
}

class RunLog {
  readonly lines: PipelineLogLine[] = []
  /** G11 — values minted mid-run (an OIDC token) are masked from then on, like a secret */
  private extra: (line: string) => string = (line) => line
  private readonly minted: string[] = []
  constructor(
    private readonly r: Redis,
    private readonly runId: string,
    private readonly mask: (line: string) => string,
  ) {}

  addSecret(value: string): void {
    this.minted.push(value)
    this.extra = makeMasker(this.minted)
  }

  write(jobId: string, stepId: string, stream: PipelineLogLine['stream'], raw: string): void {
    const entry: PipelineLogLine = { jobId, stepId, stream, line: this.extra(this.mask(raw)), t: new Date().toISOString() }
    if (this.lines.length < config.PIPELINE_LOG_MAX_LINES) this.lines.push(entry)
    // fire-and-forget: log streaming must never fail the run
    void publishRealtimeEvent(this.r, `pipeline-run:${this.runId}`, entry, 'log').catch(() => {})
  }

  status(payload: Record<string, unknown>): void {
    void publishRealtimeEvent(this.r, `pipeline-run:${this.runId}`, payload, 'status').catch(() => {})
  }
}

/** Writable that splits a byte stream into lines and forwards each one. */
function lineSink(onLine: (line: string) => void): Writable {
  let buf = ''
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        onLine(buf.slice(0, nl).replace(/\r$/, ''))
        buf = buf.slice(nl + 1)
      }
      cb()
    },
    final(cb) {
      if (buf.length > 0) onLine(buf)
      cb()
    },
  })
}

/**
 * The secrets a job of this project is given — group, managed-registry and
 * project secrets, project winning. Shared with G7's debug sessions, which
 * re-check the requester's role before using it.
 */
export async function loadRunSecrets(workspaceId: string, projectId: string): Promise<Record<string, string>> {
  const groupSecrets = extraSecretsProvider
    ? await extraSecretsProvider(workspaceId, projectId).catch(() => ({}) as Record<string, string>)
    : {}
  const projectSecrets = await vault.getAll('pipeline', projectId).catch(() => ({}) as Record<string, string>)
  const baseSecrets = baseSecretsProvider
    ? await baseSecretsProvider(workspaceId, projectId).catch(() => ({}) as Record<string, string>)
    : {}
  return { ...baseSecrets, ...groupSecrets, ...projectSecrets }
}

// ---- job/step state recorded into pipeline_runs.jobs (§12.1) ---------------------

type StepState = {
  name: string
  status: 'queued' | 'running' | 'success' | 'error' | 'canceled' | 'skipped'
  exitCode?: number
  startedAt?: string
  finishedAt?: string
  /** PLAN_11 §17 — set by `test-report`, so the run row carries its own counts */
  tests?: { total: number; passed: number; failed: number; skipped: number; durationMs: number }
  /** PLAN_11 §19 — set by `http-test` */
  checks?: { total: number; passed: number; failed: number }
  /**
   * PLAN_11 R1 §43 — how many tries this step took. Present only when the step
   * was retried, so an unretried run row looks exactly as it does today; when it
   * is present it is the number people want when they are hunting flakiness.
   */
  attempts?: number
  /** PLAN_11 R1 §43 — the step failed but `continueOnError` let the job carry on */
  tolerated?: boolean
  /** K6_TESTING L3 — set by `load-test`: the run it started and how that run went */
  loadTest?: { runId: string; number: number; status: string; requests: number | null; p95Ms: number | null; errorRate: number | null; vusMax: number | null }
  /** BURPSUITE Phase 7 — set by `security-gate`: the verdict and the run behind it */
  securityGate?: { gateId: string; runId: string | null; status: string; blocking: number; considered: number }
  /** docs/CI_GAPS.md G6 — set by `test-split`: this node's share and what it should take (null = no timings yet) */
  split?: { node: number; total: number; files: number; expectedMs: number | null }
  /** docs/CI_GAPS.md B1 — set by `test-split`: how many of its files the change touches (changedFiles null = not known) */
  impact?: { changedFiles: number | null; impacted: number; files: number; top: Array<{ path: string; reasons: string[] }> }
  /** PLAN_11 R2 §12 — set by `scan` */
  scan?: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number }
}
type JobState = {
  id: string
  name: string
  status: 'queued' | 'running' | 'success' | 'error' | 'canceled' | 'skipped'
  startedAt?: string
  finishedAt?: string
  /** docs/CI.md — where the job container ran, so CI health can answer per runner */
  runner?: { host: string; label: string; image: string; worker: string }
  /** docs/CI_GAPS.md G5/G6 — this job is one copy of a matrix or parallel job */
  group?: JobGroup
  steps: StepState[]
}

/**
 * The machine a job ran on, as CI health groups it: the Docker host behind
 * `DOCKER_HOST` (the job container's machine), not the worker process that
 * drove it — two workers sharing one daemon are one runner.
 */
function runnerIdentity(runsOn: string): NonNullable<JobState['runner']> {
  const dockerHost = process.env.DOCKER_HOST
  let host = 'local docker'
  if (dockerHost && !dockerHost.startsWith('unix://') && !dockerHost.startsWith('npipe://')) {
    try {
      host = new URL(dockerHost).hostname || dockerHost
    } catch {
      host = dockerHost
    }
  }
  return { host, label: runsOn, image: resolveImage(runsOn), worker: hostname() }
}

const nowIso = (): string => new Date().toISOString()

/** PLAN_6 §33 phase a builtin step belongs to — anything else is still "building". */
function phaseForStep(uses: string | undefined): AppEventPhase {
  if (uses === 'test' || uses === 'test-report' || uses === 'scan' || uses === 'load-test' || uses === 'security-gate' || uses === 'test-split') return 'testing'
  if (uses === 'http-test') return 'health_check'
  if (uses === 'docker-build' || uses === 'docker-push' || uses === 'upload-artifact' || uses === 'publish-static')
    return 'packaging'
  if (uses === 'deploy') return 'deploying'
  return 'building'
}

/**
 * A JVM build's command for `goal`, by what the workspace holds: the wrapper
 * when one is committed (through `sh` — one committed from Windows has no
 * executable bit), else the tool itself. Ends the `if` chain it is spliced into.
 */
const jvmBranches = (maven: string, gradle: string): string =>
  `elif [ -f mvnw ]; then sh ./mvnw -B ${maven}; ` +
  `elif [ -f pom.xml ]; then mvn -B ${maven}; ` +
  `elif [ -f gradlew ]; then sh ./gradlew --no-daemon ${gradle}; ` +
  `elif [ -f build.gradle ] || [ -f build.gradle.kts ]; then gradle --no-daemon ${gradle}; `

/** Built-in step → shell script (§12.3). */
export function builtinScript(step: PipelineStep): string {
  const w = (step.with ?? {}) as Record<string, unknown>
  switch (step.uses) {
    case 'setup-node':
      return 'node --version && npm --version'
    case 'setup-python':
      return 'python --version 2>/dev/null || python3 --version'
    case 'setup-java':
      return 'java -version'
    case 'install':
      return (
        'if [ -f package-lock.json ]; then npm ci; ' +
        'elif [ -f package.json ]; then npm install; ' +
        'elif [ -f requirements.txt ]; then pip install -r requirements.txt; ' +
        // Maven and Gradle resolve as part of the build; there is no separate install
        'else echo "nothing to install"; fi'
      )
    // npm stays the answer for a workspace that is recognisably nothing else,
    // which is what these two did before they knew about any other stack
    case 'test':
      if (typeof w.command === 'string') return w.command
      return `if [ -f package.json ]; then npm test; ${jvmBranches('test', 'test')}else npm test; fi`
    case 'build':
      if (typeof w.command === 'string') return w.command
      return `if [ -f package.json ]; then npm run build; ${jvmBranches('package -DskipTests', 'build -x test')}else npm run build; fi`
    default:
      return step.run ?? ''
  }
}

// ---- processor -----------------------------------------------------------------

export async function processPipelineRun(job: Pick<Job<QueuePayloads['pipeline-jobs']>, 'data'>): Promise<void> {
  const data = job.data
  try {
    await executeRun(data)
  } catch (err) {
    log.error({ err: (err as Error).message, runId: data.runId }, 'pipeline run escaped')
    if (data.runId) {
      await db
        .update(pipelineRuns)
        .set({ status: 'error', error: (err as Error).message, finishedAt: nowIso() })
        .where(eq(pipelineRuns.id, data.runId))
        .catch(() => {})
    }
  }
}

async function executeRun(data: QueuePayloads['pipeline-jobs']): Promise<void> {
  const r = redis()

  let project: ProjectRow
  try {
    project = await loadProject(data.meta.workspaceId, data.projectId)
  } catch {
    if (data.runId) await patchRun(data.runId, { status: 'error', error: 'project deleted', finishedAt: nowIso() })
    return
  }

  // scheduler-produced jobs carry no runId — create the numbered row here
  let run: PipelineRunRow
  if (data.runId) {
    const [row] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, data.runId)).limit(1)
    if (!row || row.status !== 'queued') return // canceled/claimed while queued
    run = row
  } else {
    run = await createRun(project, 'schedule', null)
  }

  // §12.3 per-project concurrency: redis semaphore; over-limit runs bounce back
  // to the queue with a delay and stay `queued`
  const semaphore = pipelineActiveKey(project.id)
  const active = await r.incr(semaphore)
  await r.expire(semaphore, 2 * 3600)
  if (active > project.concurrencyLimit) {
    await r.decr(semaphore)
    await requeuePipelineRun(run)
    return
  }

  const started = Date.now()
  const startedAt = nowIso()
  const containers = new Map<string, Docker.Container>()
  // the cancel check runs before the run log exists; it reports through this once it does
  let noteCancel: (line: string) => void = () => {}
  // docs/CI_GAPS.md G12 — the run's shared volume, when any job persists files
  let workspace: RunWorkspace | null = null
  let cancelRequested = false
  let cancelReason = 'canceled by user'
  // docs/CI_GAPS.md G3 — set when a `deploy` step starts; from then on a newer
  // run can no longer supersede this one (a person's cancel still can)
  let shipping = false
  let supersedeRefused = false

  const isCanceled = async (): Promise<boolean> => {
    if (cancelRequested) return true
    const flag = await r.get(pipelineCancelKey(run.id))
    if (flag === null) return false
    if (flag === PIPELINE_CANCEL_SUPERSEDED) {
      if (shipping) {
        if (!supersedeRefused) {
          supersedeRefused = true
          noteCancel('a newer run superseded this one, but a deploy has started — finishing it')
        }
        return false
      }
      cancelReason = 'superseded by a newer run'
    } else {
      cancelReason = 'canceled by user'
    }
    cancelRequested = true
    return true
  }
  // cancel poller: kills every live job container so `docker exec` streams end (§12.2 cancel)
  const cancelPoller = setInterval(() => {
    void isCanceled().then((canceled) => {
      if (!canceled) return
      for (const container of containers.values()) void container.kill().catch(() => {})
    })
  }, 1000)
  // liveness: what lets cancel finish a run whose worker died (see pipelineAliveKey)
  const aliveKey = pipelineAliveKey(run.id)
  const markAlive = () => void r.set(aliveKey, '1', 'EX', 60).catch(() => {})
  markAlive()
  const alivePoller = setInterval(markAlive, 15_000)

  // secrets injected as env + masked in every log line (§22.7); secret groups
  // (§13.4, plan 10) merge underneath — project-level secrets win on key clash
  const groupSecrets = extraSecretsProvider
    ? await extraSecretsProvider(project.workspaceId, project.id).catch(() => ({}) as Record<string, string>)
    : {}
  const projectSecrets = await vault.getAll('pipeline', project.id).catch(() => ({}) as Record<string, string>)
  // managed-registry creds sit underneath: the user's own REGISTRY_* wins (§A2)
  const baseSecrets = baseSecretsProvider
    ? await baseSecretsProvider(project.workspaceId, project.id).catch(() => ({}) as Record<string, string>)
    : {}
  const secrets = { ...baseSecrets, ...groupSecrets, ...projectSecrets }
  const logger = new RunLog(r, run.id, makeMasker(Object.values(secrets)))
  noteCancel = (line) => logger.write('', '', 'system', line)

  const jobStates: JobState[] = []
  const artifactRefs: string[] = [...((run.artifactRefs as string[] | null) ?? [])]
  // PLAN_11 §21 — what this build produced. `docker-push` wins over
  // `docker-build`: a pushed reference is the one another machine can pull.
  const images: { ref: string | null; digest: string | null } = { ref: null, digest: null }
  // PLAN_11 R2 §42 — filled in by `docker-push` when the workspace stores a key
  const signature: { value: ReleaseSignature | null } = { value: null }

  // resolved inside the try below; hoisted because the release needs it
  let commit = run.commit as CommitRef | null

  /**
   * PLAN_11 §22 — this run's release, created the first time something needs it.
   * A `deploy` step needs one mid-run; a run without a deploy step gets one when
   * it goes green. `createReleaseForRun` is idempotent per run, so both paths
   * converge on a single immutable row.
   */
  let release: ReleaseRow | null = null
  const ensureRelease = async (): Promise<ReleaseRow | null> => {
    if (release) return release
    try {
      release = await createReleaseForRun({
        project,
        run,
        commit,
        imageRef: images.ref,
        imageDigest: images.digest,
        artifactRefs,
        signature: signature.value,
      })
      logger.write('', '', 'system', `release #${release.number} ${release.version}${release.imageRef ? ` → ${release.imageRef}` : ''}`)
      await emitForProject(project.id, {
        runId: run.id,
        type: 'ReleaseCreated',
        phase: 'packaging',
        status: 'success',
        message: `Release #${release.number} (${release.version})`,
        data: { releaseId: release.id, number: release.number, version: release.version, imageRef: release.imageRef },
      })
    } catch (err) {
      // a release is a record, not the build — failing to write one must not
      // retroactively fail a build that actually succeeded
      log.warn({ err: (err as Error).message, runId: run.id }, 'release creation failed')
      logger.write('', '', 'system', `could not record a release: ${(err as Error).message}`)
      release = null
    }
    return release
  }

  const finish = async (status: 'ready' | 'error' | 'canceled', error: string | null): Promise<void> => {
    const durationMs = Date.now() - started
    const logRef = await archiveRun(project, run, status, jobStates, logger.lines, durationMs)
    await patchRun(run.id, {
      status,
      startedAt,
      finishedAt: nowIso(),
      durationMs,
      jobs: jobStates,
      artifactRefs,
      logRef,
      error,
    })
    logger.status({ runId: run.id, status, durationMs })
    await emitForProject(project.id, {
      runId: run.id,
      type: status === 'ready' ? 'BuildCompleted' : status === 'canceled' ? 'BuildCanceled' : 'BuildFailed',
      phase: status === 'ready' ? 'packaging' : status === 'canceled' ? 'canceled' : 'failed',
      status: status === 'ready' ? 'success' : status === 'canceled' ? 'skipped' : 'failed',
      message: error ?? (status === 'ready' ? 'Build finished' : ''),
      durationMs,
      data: { runNumber: run.number },
    })
    if (status === 'error' && project.createdBy) {
      await notifyUser(r, project.createdBy, {
        kind: 'pipeline.run_failed',
        projectId: project.id,
        projectName: project.name,
        runId: run.id,
        number: run.number,
        error,
      }).catch(() => {})
    }
    // docs/CI_GAPS.md B6 — a green PR build asks for its preview first, so the
    // comment below can already say one is deploying. Never fails the run.
    if (status === 'ready' && commit?.pr && previewHandler) {
      await previewHandler({ projectId: project.id, workspaceId: project.workspaceId, runId: run.id }).catch((err) =>
        log.warn({ runId: run.id, err: (err as Error).message }, 'preview not requested'),
      )
    }
    // docs/CI.md — the build summary on its pull request. After the run is
    // recorded, never instead of it: a refusal is stored, not raised.
    await postPrSummary()
  }
  const postPrSummary = async () => {
    const res = await publishPrSummary(r, project, run.id)
    if (res.outcome === 'failed') log.warn({ runId: run.id, reason: res.reason }, 'pr summary not posted')
  }

  try {
    await patchRun(run.id, { status: 'building', startedAt })
    logger.status({ runId: run.id, status: 'building' })
    await emitForProject(project.id, {
      runId: run.id,
      type: 'PipelineStarted',
      phase: 'building',
      status: 'running',
      message: `Build #${run.number} started`,
      data: { runNumber: run.number, trigger: run.trigger },
    })

    let driver: GitProviderDriver
    try {
      driver = await driverForProject(project)
    } catch (err) {
      return await finish('error', `git connection unavailable: ${(err as Error).message}`)
    }

    // resolve the commit when the trigger didn't carry one (manual/schedule)
    if (!commit) {
      try {
        const [head] = await driver.listCommits(project.repo, project.defaultBranch, 1)
        commit = head
          ? { sha: head.sha, shortSha: head.shortSha, message: head.message, author: head.author, authorAvatar: head.authorAvatar, branch: project.defaultBranch }
          : null
      } catch (err) {
        return await finish('error', `could not resolve commit: ${(err as Error).message}`)
      }
      if (!commit) return await finish('error', `no commits on ${project.defaultBranch}`)
      await patchRun(run.id, { commit })
    }
    const ref = commit.sha

    let stored: PipelineDef
    let def: RunDef
    try {
      stored = await resolvePipelineDef(project, driver, ref)
      // docs/CI_GAPS.md G5/G6 — matrix cells and parallel nodes become ordinary
      // jobs here; everything below this line only ever sees jobs
      def = expandJobs(stored)
    } catch (err) {
      return await finish('error', (err as Error).message)
    }

    // yaml defs are fetched at run time, so trigger matching happens here (§12.2)
    const triggerBlock = triggerMismatch(def, run.trigger, commit.branch)
    if (triggerBlock) return await finish('canceled', triggerBlock)

    // One read of the changed-file list per run, shared by the path filter (G4),
    // `changed()` (G9) and `test-split`'s impact order (B1). A COMPLETE list is
    // recorded on the run, which is what B1's history and B3 read later.
    let listingMemo: Promise<{ files: string[] | null; note: string | null }> | null = null
    const changedListing = (): Promise<{ files: string[] | null; note: string | null }> => {
      listingMemo ??= (async () => {
        const base = compareBaseFor(commit!, run.trigger, project.defaultBranch)
        const listed = base ? await changedFiles(driver, project.repo, commit!, base) : { files: null, note: 'nothing to compare this commit with' }
        if (listed.files) await recordChangedFiles(run.id, listed.files).catch(() => undefined)
        return listed
      })().catch((err: unknown) => ({ files: null, note: `could not list changed files: ${(err as Error).message}` }))
      return listingMemo
    }

    // docs/CI_GAPS.md G4 — path filters. Skipped only when the changed-file list
    // is known in FULL and nothing in it is relevant; anything less builds.
    const filter = pathFilterFor(def, run.trigger)
    if (filter) {
      const listed = await changedListing()
      const skip = pathFilterVerdict(filter, listed.files)
      if (skip) return await finish('canceled', `skipped: ${skip}`)
      logger.write(
        '',
        '',
        'system',
        listed.files ? `path filter: ${listed.files.length} changed file(s), at least one relevant` : `path filter not applied — ${listed.note}; building`,
      )
    }

    workspace = runWorkspaceFor(def, run.id)

    // G9 — `changed('…')` reads the same compare the path filter uses, once per
    // run and only when a condition asks; an unknown list reads as "changed"
    const changedList = async (): Promise<string[] | null> => (await changedListing()).files

    for (const jobDef of def.jobs) {
      jobStates.push({
        id: jobDef.id,
        name: jobDef.name ?? jobDef.id,
        ...(jobDef.group ? { group: jobDef.group } : {}),
        status: 'queued',
        steps: jobDef.steps.map((s, i) => ({ name: s.name ?? s.uses ?? `step-${i + 1}`, status: 'queued' })),
      })
    }
    const stateOf = (id: string): JobState => jobStates.find((j) => j.id === id)!

    const ctx: JobContext = {
      stored,
      project,
      run,
      commit,
      driver,
      ref,
      branch: commit.branch,
      secrets,
      logger,
      containers,
      deadlines: new Map(),
      artifactRefs,
      images,
      signature,
      isCanceled,
      markShipping: () => {
        shipping = true
      },
      def,
      workspace,
      ensureRelease: () => ensureRelease(),
      layerCache: { ref: null },
      target: deployTargetFor(def, run.environment, (project.branchRules as BranchRule[] | null) ?? [], commit.branch),
      deployedEnvironments: new Set(),
      changedList,
      changedListing,
    }
    if (ctx.target) logger.write('', '', 'system', `deploy target: ${ctx.target.environment} (chosen for this run)`)

    // DAG execution (§12.3): launch every job whose needs all succeeded; jobs
    // with a failed/skipped dependency are skipped. Independent jobs run in
    // parallel — wall-clock is the critical path, not the job sum.
    const running = new Map<string, Promise<void>>()
    const launch = (jobDef: RunJob): void => {
      const state = stateOf(jobDef.id)
      state.status = 'running'
      state.startedAt = nowIso()
      state.runner = runnerIdentity(jobDef.runsOn)
      logger.status({ runId: run.id, jobId: jobDef.id, status: 'running' })
      running.set(
        jobDef.id,
        // G10 — a placed job runs on a Fleet Agent host, as one signed command
        (jobDef.placement ? runPlacedJob : runJob)(ctx, jobDef, state)
          .catch((err) => {
            state.status = 'error'
            logger.write(jobDef.id, '', 'system', `job crashed: ${(err as Error).message}`)
          })
          .finally(() => {
            state.finishedAt = nowIso()
            logger.status({ runId: run.id, jobId: jobDef.id, status: stateOf(jobDef.id).status })
            running.delete(jobDef.id)
          }),
      )
    }

    while (jobStates.some((j) => j.status === 'queued') || running.size > 0) {
      if (await isCanceled()) break
      for (const jobDef of def.jobs) {
        const state = stateOf(jobDef.id)
        if (state.status !== 'queued') continue
        const needs = jobDef.needs.map(stateOf)
        // G9 — a job condition is decided once every job it needs has finished
        if (jobDef.if) {
          if (needs.some((n) => n.status === 'queued' || n.status === 'running')) continue
          const failedNeed = needs.some((n) => n.status === 'error' || n.status === 'canceled')
          const skippedNeed = needs.some((n) => n.status === 'skipped')
          const cond = await conditionContext(ctx, jobDef, jobEnvFor(ctx, jobDef), jobDef.if, failedNeed || (skippedNeed && !conditionHasStatus(jobDef.if)))
          if (conditionHolds(jobDef.if, cond)) {
            launch(jobDef)
          } else {
            state.status = 'skipped'
            state.steps.forEach((s) => (s.status = 'skipped'))
            logger.write(jobDef.id, '', 'system', `skipped — if: ${jobDef.if}`)
          }
          continue
        }
        if (needs.some((n) => n.status === 'error' || n.status === 'skipped' || n.status === 'canceled')) {
          state.status = 'skipped'
          state.steps.forEach((s) => (s.status = 'skipped'))
          logger.write(jobDef.id, '', 'system', 'skipped: a needed job did not succeed')
          continue
        }
        if (needs.every((n) => n.status === 'success')) launch(jobDef)
      }
      if (running.size > 0) await Promise.race(running.values())
      else if (jobStates.some((j) => j.status === 'queued')) break // defensive: nothing runnable
    }
    await Promise.allSettled(running.values())

    if (cancelRequested) {
      for (const j of jobStates) {
        if (j.status === 'queued' || j.status === 'running') j.status = 'canceled'
      }
      return await finish('canceled', cancelReason)
    }
    const failed = jobStates.filter((j) => j.status === 'error')
    if (failed.length > 0) {
      await finish('error', `job${failed.length > 1 ? 's' : ''} failed: ${failed.map((j) => j.id).join(', ')}`)
      // docs/CI.md §5 — after the failure is recorded, never instead of it
      await maybeAutoRetry(project, run, commit, def, jobStates, (line) => log.info({ runId: run.id }, line))
      // re-post so the comment says which build retried it, when one did
      if (commit?.pr && (await autoRetriedFrom(run.id))) await postPrSummary()
      return
    }
    // PLAN_11 §21: every successful build produces an immutable release, whether
    // or not anything deploys it. Recorded before `finish` so the archived log
    // and the run's timeline both carry the release number.
    const built = await ensureRelease()
    await finish('ready', null)

    // §13.2 autoDeploy branch rule: run success on a matching branch triggers a
    // deployment even without an explicit deploy step (plan 10 task 3).
    // Not when a deploy step already shipped there (one release, not two), and
    // not to a different environment than the run was asked for — "deploy main
    // to staging" must not also ship main to production.
    // a pull request's head branch matching a rule is not a push to it: the push
    // of that branch already deployed (or will), and a PR ships to its preview
    if (deployHandler && commit.branch && run.trigger === 'pr') {
      logger.write('', '', 'system', 'auto-deploy skipped: a pull-request build does not deploy to a branch environment')
    } else if (deployHandler && commit.branch) {
      const rules = (project.branchRules as BranchRule[] | null) ?? []
      const rule = rules.find((r) => r.autoDeploy && matchesPattern(r.pattern, commit!.branch!))
      if (
        rule &&
        !ctx.deployedEnvironments.has(rule.environment) &&
        (!run.environment || run.environment === rule.environment)
      ) {
        logger.write('', '', 'system', `auto-deploy → ${rule.environment} (branch rule ${rule.pattern})`)
        await deployHandler({
          workspaceId: project.workspaceId,
          projectId: project.id,
          runId: run.id,
          environment: rule.environment,
          branch: commit.branch,
          sha: commit.sha,
          releaseId: built?.id ?? null,
          imageRef: built?.imageRef ?? null,
        }).catch((err) => logger.write('', '', 'system', `auto-deploy failed: ${(err as Error).message}`))
      }
    }
  } finally {
    clearInterval(cancelPoller)
    clearInterval(alivePoller)
    await r.del(aliveKey).catch(() => {})
    for (const container of containers.values()) {
      void container.remove({ force: true }).catch(() => {})
    }
    await r.decr(semaphore).catch(() => {})
    await r.del(pipelineCancelKey(run.id)).catch(() => {})
    await removeRunWorkspace(workspace)
  }
}

/** Non-null result = human-readable reason the def's triggers reject this run. */
export function triggerMismatch(def: PipelineDef, trigger: string, branch: string | null): string | null {
  const t = def.triggers
  switch (trigger) {
    case 'push': {
      if (!t.push) return 'no push trigger in pipeline definition'
      const branches = t.push.branches ?? ['*']
      if (branch && !branches.some((p) => matchesPattern(p, branch))) {
        return `push trigger does not match branch ${branch}`
      }
      return null
    }
    case 'pr':
      return t.pullRequest ? null : 'no pullRequest trigger in pipeline definition'
    case 'tag': {
      if (!t.tags) return 'no tag trigger in pipeline definition'
      if (branch && !t.tags.some((p) => matchesPattern(p, branch))) return `tag trigger does not match ${branch}`
      return null
    }
    case 'manual':
      return t.manual === false ? 'manual runs disabled in pipeline definition' : null
    default:
      return null // schedule runs were created from the def itself
  }
}

// ---- single job in an ephemeral container -----------------------------------------

interface JobContext {
  project: ProjectRow
  run: PipelineRunRow
  commit: CommitRef | null
  driver: GitProviderDriver
  ref: string
  branch: string | null
  secrets: Record<string, string>
  logger: RunLog
  containers: Map<string, Docker.Container>
  /** each running job's timeout clock — a step pauses it while it queues for something shared (pipelines/deadline.ts) */
  deadlines: Map<string, JobDeadline>
  artifactRefs: string[]
  /** PLAN_11 §21 — registry references produced by this run; the last push wins */
  images: { ref: string | null; digest: string | null }
  /** PLAN_11 R2 §42 — the cosign record, when a push was signed */
  signature: { value: ReleaseSignature | null }
  isCanceled: () => Promise<boolean>
  /** G3 — a deploy step is starting: a newer run may no longer supersede this one */
  markShipping: () => void
  /** the whole definition, expanded (G5/G6) — G12 needs to know what the jobs upstream persisted */
  def: RunDef
  /** the definition before matrix / parallelism expansion — G10 approvals are pinned to the job as written */
  stored: PipelineDef
  /** G2 — the `:buildcache` tag `docker-build` left for `docker-push` to publish, when this build may write the cache */
  layerCache: { ref: string | null }
  /** G9 — files this push / PR changed, for `changed('…')`; null when unknown */
  changedList: () => Promise<string[] | null>
  /** B1 — the same read with the reason it is unknown, for `test-split`'s impact order */
  changedListing: () => Promise<{ files: string[] | null; note: string | null }>
  /** G12 — the run's shared volume, or null when no job persists anything */
  workspace: RunWorkspace | null
  /** PLAN_11 §22 — create-or-return this run's release (a deploy step needs one) */
  ensureRelease: () => Promise<ReleaseRow | null>
  /** the environment this run was asked to deploy to (`run.environment`) — see `deployTargetFor` */
  target: DeployTarget | null
  /** environments a deploy step already shipped to in this run */
  deployedEnvironments: Set<string>
}

/**
 * A manual deploy names ONE environment. A generated pipeline's deploy step
 * names the environment it was provisioned for, so without this "Deploy" on the
 * staging row built the branch and shipped it to production.
 *
 * `ownStep`: some deploy step already resolves to the target (the enterprise
 * template's staging job) — those run and every other deploy step is skipped,
 * so asking for staging never also releases to production. Otherwise the first
 * deploy step is redirected to the target and later ones are skipped: a target
 * is deployed once per run, never twice.
 */
interface DeployTarget {
  environment: string
  ownStep: boolean
  deployed: boolean
}

function stepEnvironment(stepDef: PipelineStep, rules: BranchRule[], branch: string | null): string {
  const w = (stepDef.with ?? {}) as Record<string, unknown>
  const matched = branch ? rules.find((rule) => matchesPattern(rule.pattern, branch)) : undefined
  return typeof w.environment === 'string' ? w.environment : (matched?.environment ?? 'production')
}

export function deployTargetFor(
  def: PipelineDef,
  environment: string | null,
  rules: BranchRule[],
  branch: string | null,
): DeployTarget | null {
  if (!environment) return null
  const ownStep = def.jobs.some((job) =>
    job.steps.some((step) => step.uses === 'deploy' && stepEnvironment(step, rules, branch) === environment),
  )
  return { environment, ownStep, deployed: false }
}

/** Where this deploy step ships, or null when the run's target says to skip it. */
export function resolveDeployEnvironment(
  stepDef: PipelineStep,
  rules: BranchRule[],
  branch: string | null,
  target: DeployTarget | null,
): string | null {
  const own = stepEnvironment(stepDef, rules, branch)
  if (!target) return own
  if (target.ownStep) return own === target.environment ? own : null
  if (target.deployed) return null
  target.deployed = true
  return target.environment
}

/**
 * §20: `always` never resurrects a step that ships something. A failed test
 * stage must not be able to publish an image or deploy, whatever the definition
 * says — reporting and cleanup are what "run anyway" is for.
 */
const ships = (step: PipelineStep): boolean => step.uses !== undefined && SHIPPING_STEPS.has(step.uses)
const runsAfterFailure = (step: PipelineStep): boolean => step.always && !ships(step) && !gatingScan(step)

/**
 * PLAN_11 R1 §43: `continueOnError` is refused for shipping steps by the schema,
 * but the gate is re-checked here — a definition stored before the schema
 * existed, or written straight into the column, must not be able to let a failed
 * deploy pass for a green build.
 */
const gatingScan = (step: PipelineStep): boolean =>
  step.uses === 'scan' && ((step.with as Record<string, unknown> | undefined)?.failOn ?? 'high') !== 'none'
const mayTolerateFailure = (step: PipelineStep): boolean =>
  step.continueOnError === true && !ships(step) && !gatingScan(step)

/**
 * PLAN_11 R1 §16 — a definition's `resources` is a REQUEST. Clamp it against the
 * host ceiling and say so in the log; a job that silently got a quarter of what
 * it asked for is a job whose timings nobody can explain.
 */
export function clampJobResources(
  requested: JobResources | undefined,
  onClamp: (line: string) => void,
): { NanoCpus?: number; Memory?: number; StorageOpt?: Record<string, string> } {
  if (!requested) return {}
  const host: { NanoCpus?: number; Memory?: number; StorageOpt?: Record<string, string> } = {}
  const clamp = (want: number, ceiling: number, unit: string): number => {
    if (want <= ceiling) return want
    onClamp(`requested ${want}${unit} but this runner allows at most ${ceiling}${unit} — clamped`)
    return ceiling
  }
  if (requested.cpus !== undefined) {
    host.NanoCpus = Math.round(clamp(requested.cpus, config.PIPELINE_MAX_JOB_CPUS, ' CPUs') * 1e9)
  }
  if (requested.memoryMb !== undefined) {
    host.Memory = clamp(requested.memoryMb, config.PIPELINE_MAX_JOB_MEMORY_MB, 'MB of memory') * 1024 * 1024
  }
  if (requested.diskMb !== undefined) {
    const mb = clamp(requested.diskMb, config.PIPELINE_MAX_JOB_DISK_MB, 'MB of disk')
    host.StorageOpt = { size: `${mb}M` }
  }
  return host
}

/**
 * PLAN_11 R1 §43 — per-step wall clock for a SHELL step.
 *
 * `timeout(1)` is not portable across the runner images (busybox spelled it
 * `-t SECONDS` for years), so the watchdog is written in POSIX shell: run the
 * step in a subshell, TERM it after the deadline, KILL it five seconds later,
 * and still exit with the step's own status. Wrapping in `( … )` keeps the
 * script verbatim — nothing is re-quoted, so nothing can be re-interpreted.
 */
export function withStepWatchdog(script: string, timeoutSeconds: number): string {
  return [
    '(',
    script,
    ') &',
    '__ibrahim_step=$!',
    `( sleep ${timeoutSeconds}; kill -TERM $__ibrahim_step 2>/dev/null; sleep 5; kill -KILL $__ibrahim_step 2>/dev/null ) &`,
    '__ibrahim_watchdog=$!',
    'wait $__ibrahim_step',
    '__ibrahim_rc=$?',
    'kill $__ibrahim_watchdog 2>/dev/null',
    'exit $__ibrahim_rc',
  ].join('\n')
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function runJob(ctx: JobContext, jobDef: RunJob, state: JobState): Promise<void> {
  const { logger } = ctx
  const image = resolveImage(jobDef.runsOn)
  logger.write(jobDef.id, '', 'system', `job ${jobDef.id}: image ${image}`)

  try {
    await ensureImage(image)
  } catch (err) {
    state.status = 'error'
    logger.write(jobDef.id, '', 'stderr', `image pull failed: ${(err as Error).message}`)
    return
  }

  // ahead of the secrets, so a project that sets its own MAVEN_OPTS keeps it
  const user = await imageUser(image).catch(() => '')
  const cache = dependencyCache(ctx.project.id, ctx.run.trigger, user)
  if (cache.describe) logger.write(jobDef.id, '', 'system', cache.describe)
  const env = [...cache.env, ...Object.entries(ctx.secrets).map(([k, v]) => `${k}=${v}`)]
  env.push(`CI=true`, `IBRAHIM_RUN_ID=${ctx.run.id}`, `IBRAHIM_SHA=${ctx.ref}`, `IBRAHIM_BRANCH=${ctx.branch ?? ''}`)
  // G11 — a cloud identity, only when the job asked for one
  const oidc = await jobOidc(ctx, jobDef)
  if (oidc && 'error' in oidc) {
    state.status = 'error'
    state.steps.forEach((step) => (step.status = 'skipped'))
    logger.write(jobDef.id, '', 'stderr', `oidc: ${oidc.error}`)
    return
  }
  if (oidc) env.push(...oidc.env)
  // G5/G6 — which copy this is; G6 — where `test-split` leaves this node's files
  env.push(...groupEnv(jobDef.group))
  if (jobDef.steps.some((s) => s.uses === 'test-split')) env.push(`IBRAHIM_TEST_FILES=${TEST_FILES_PATH}`, `IBRAHIM_IMPACTED_TEST_FILES=${IMPACTED_FILES_PATH}`)

  const labels = { 'ibrahim.pipeline-run': ctx.run.id, 'ibrahim.job': jobDef.id }

  // PLAN_11 §18: sidecars come up BEFORE the job container, on a private network
  // the job then joins — a service that never becomes ready fails the job here,
  // with the service's own logs, instead of at a confusing connection refused
  // three steps later.
  let services: RunningServices = noServices()
  try {
    services = await startJobServices({
      services: jobDef.services,
      runId: ctx.run.id,
      jobId: jobDef.id,
      labels,
      onLog: (stream, line) => logger.write(jobDef.id, '', stream, line),
    })
  } catch (err) {
    state.status = 'error'
    state.steps.forEach((step) => (step.status = 'skipped'))
    logger.write(jobDef.id, '', 'stderr', (err as Error).message)
    return
  }
  for (const [serviceId, serviceContainer] of services.containers) {
    ctx.containers.set(`${jobDef.id}:${serviceId}`, serviceContainer)
  }
  env.push(...services.env)

  // PLAN_11 R1 §16 — cpu/memory/disk limits, clamped against the host ceiling
  const resources = clampJobResources(jobDef.resources, (line) => logger.write(jobDef.id, '', 'system', `job ${jobDef.id}: ${line}`))
  const binds = [...cache.binds, ...(ctx.workspace ? [ctx.workspace.bind] : [])]
  const baseHostConfig = {
    AutoRemove: false,
    ...(binds.length > 0 ? { Binds: binds } : {}),
    ...(services.networkName ? { NetworkMode: services.networkName } : {}),
  }
  const createArgs = {
    Image: image,
    Cmd: ['tail', '-f', '/dev/null'], // idle keeper — steps run via exec
    WorkingDir: '/workspace',
    Env: env,
    HostConfig: { ...baseHostConfig, ...resources },
    Labels: labels,
  }
  // `StorageOpt.size` needs a storage driver that supports quotas (xfs pquota,
  // btrfs, devicemapper). On overlay2-over-ext4 — the common case — docker
  // refuses the create outright, so a disk request must degrade to "no disk cap"
  // and SAY so, rather than making the whole pipeline unrunnable on that host.
  let container: Docker.Container
  try {
    container = await docker().createContainer(createArgs)
  } catch (err) {
    if (!resources.StorageOpt) throw err
    logger.write(
      jobDef.id,
      '',
      'system',
      `job ${jobDef.id}: this runner's storage driver cannot enforce a disk limit (${(err as Error).message}) — running without one`,
    )
    const { StorageOpt: _dropped, ...withoutDisk } = resources
    container = await docker().createContainer({ ...createArgs, HostConfig: { ...baseHostConfig, ...withoutDisk } })
  }
  ctx.containers.set(jobDef.id, container)
  await container.start()

  // paused while a step queues for the Docker host, so the limit bounds the
  // job's own work and a busy host cannot time out a build that never started
  const deadline = new JobDeadline(config.PIPELINE_JOB_TIMEOUT_MS, () => {
    logger.write(
      jobDef.id,
      '',
      'system',
      `job timeout after ${config.PIPELINE_JOB_TIMEOUT_MS}ms of work (time queued for the Docker host not counted) — killing container`,
    )
    void container.kill().catch(() => {})
  })
  ctx.deadlines.set(jobDef.id, deadline)

  try {
    if (oidc) await container.putArchive(oidcTokenArchive(oidc.token), { path: '/workspace' })
    if (!(await prepareJobContainer(ctx, jobDef, container, cache.prepare))) {
      state.status = 'error'
      state.steps.forEach((step) => (step.status = 'skipped'))
      return
    }
    // PLAN_11 §17: once a step fails the job has failed, but `always` steps
    // still run — a report step that is skipped exactly when the tests broke is
    // a report step that does not do its job. `failed` latches; it never clears.
    let failed = false
    const jobEnv = Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]))
    for (const [index, stepDef] of jobDef.steps.entries()) {
      const step = state.steps[index]!
      if (stepDef.if) {
        // G9 — a step that ships never runs after a failure, whatever it says
        const blocked = failed && (ships(stepDef) || gatingScan(stepDef))
        const cond = blocked
          ? null
          : await conditionContext(ctx, jobDef, { ...jobEnv, ...(stepDef.env ?? {}) }, stepDef.if, failed && !stepDef.always)
        if (!cond || !conditionHolds(stepDef.if, cond)) {
          step.status = 'skipped'
          if (cond) ctx.logger.write(jobDef.id, step.name, 'system', `skipped — if: ${stepDef.if}`)
          continue
        }
      } else if (failed && !runsAfterFailure(stepDef)) {
        step.status = 'skipped'
        continue
      }
      if (await ctx.isCanceled()) {
        step.status = 'canceled'
        state.status = 'canceled'
        return
      }
      // G3 — from the first deploy on, this run finishes even if a newer one lands
      if (stepDef.uses === 'deploy') ctx.markShipping()
      step.status = 'running'
      step.startedAt = nowIso()
      const stepId = step.name
      // PLAN_11 R1 §43: a failed step that is tolerated is still recorded
      // `error` — the only difference is that the job keeps going.
      const tolerate = (): boolean => {
        if (!mayTolerateFailure(stepDef)) return false
        step.tolerated = true
        logger.write(jobDef.id, stepId, 'system', 'step failed, but it is marked continue-on-error — the job carries on')
        return true
      }
      try {
        const ok = await runStepWithPolicy(ctx, jobDef, container, stepDef, stepId, step)
        step.finishedAt = nowIso()
        if (!ok) {
          step.status = (await ctx.isCanceled()) ? 'canceled' : 'error'
          if (step.status === 'canceled') {
            state.status = 'canceled'
            state.steps.slice(index + 1).forEach((s) => (s.status = 'skipped'))
            await emitStepEvent(ctx, jobDef, stepDef, step, false)
            return
          }
          await emitStepEvent(ctx, jobDef, stepDef, step, false)
          if (tolerate()) continue
          state.status = 'error'
          failed = true
          continue
        }
        step.status = 'success'
        await emitStepEvent(ctx, jobDef, stepDef, step, true)
      } catch (err) {
        step.finishedAt = nowIso()
        step.status = (await ctx.isCanceled()) ? 'canceled' : 'error'
        logger.write(jobDef.id, stepId, 'stderr', `step failed: ${(err as Error).message}`)
        await emitStepEvent(ctx, jobDef, stepDef, step, false, (err as Error).message)
        if (step.status === 'canceled') {
          state.status = 'canceled'
          state.steps.slice(index + 1).forEach((s) => (s.status = 'skipped'))
          return
        }
        if (tolerate()) continue
        state.status = 'error'
        failed = true
        continue
      }
    }
    if (!failed) {
      // G12 — a job's persisted paths are part of its success: a dependant that
      // attaches expects them, so a missing one fails THIS job, where it is fixable
      state.status = (await persistJobWorkspace(ctx, jobDef, container)) ? 'success' : 'error'
    }
  } finally {
    deadline.clear()
    ctx.deadlines.delete(jobDef.id)
    ctx.containers.delete(jobDef.id)
    await container.remove({ force: true }).catch(() => {})
    // the job container has to go first: the network cannot be removed while
    // anything is still attached to it
    for (const serviceId of services.containers.keys()) ctx.containers.delete(`${jobDef.id}:${serviceId}`)
    await services.stop()
  }
}

/**
 * docs/CI_GAPS.md G10 — run a whole job on a Fleet Agent host. See placement.ts
 * for the model; what this does in order:
 *
 *  1. the approval: an admin's, pinned to the job as written — else fail closed
 *  2. the host: by role tag or name, online and enrolled
 *  3. the source archive and the env file (secrets, OIDC token) into object
 *     storage behind URLs that expire with the job, never into the command
 *  4. one `run-script`, then the step markers in its output back into state
 */
async function runPlacedJob(ctx: JobContext, jobDef: RunJob, state: JobState): Promise<void> {
  const { logger } = ctx
  const placement = jobDef.placement!
  const fail = (line: string) => {
    state.status = 'error'
    state.steps.forEach((s) => (s.status = s.status === 'queued' ? 'skipped' : s.status))
    logger.write(jobDef.id, '', 'stderr', line)
  }
  const baseId = jobDef.group?.of ?? jobDef.id
  const written = ctx.stored.jobs.find((j) => j.id === baseId)
  if (!written) return fail(`placement: job "${baseId}" is not in the stored definition`)
  const hash = placementHash(written)
  const approval = await placementApproval(ctx.project.id, baseId)
  if (!approval || approval.jobHash !== hash) {
    return fail(
      approval
        ? `placement: "${baseId}" changed since an admin approved it to run on a Fleet Agent host — approve it again (Build settings → Jobs on your hosts)`
        : `placement: "${baseId}" runs on a Fleet Agent host and needs an admin's approval first (Build settings → Jobs on your hosts)`,
    )
  }
  if (!s3Configured()) return fail('placement: object storage is not configured, so the source cannot reach the host (S3_* settings)')

  // a fork's code on somebody's own machine, with this workspace's secrets, is the attack self-hosted runners are known for
  if (ctx.run.trigger === 'pr' && ctx.commit?.fork !== false) {
    return fail('placement: a pull request that may come from a fork never runs on a Fleet Agent host')
  }
  // copies of one job spread across the matching hosts
  const spread = ctx.def.jobs.filter((j) => (j.group?.of ?? j.id) === baseId).findIndex((j) => j.id === jobDef.id)
  const node = await resolvePlacementNode(ctx.project.workspaceId, placement, Math.max(0, spread))
  if ('error' in node) return fail(`placement: ${node.error}`)
  const image = placement.container ? resolveImage(jobDef.runsOn) : null
  state.runner = { host: node.name, label: placement.label ?? placement.node ?? '', image: image ?? 'host', worker: hostname() }
  logger.write(jobDef.id, '', 'system', `job ${jobDef.id}: on Fleet Agent host ${node.name}${image ? ` in ${image}` : ' (directly on the host)'}`)

  const oidc = await jobOidc(ctx, jobDef)
  if (oidc && 'error' in oidc) return fail(`oidc: ${oidc.error}`)

  // secrets are the run's, exactly as the platform runner hands them out
  const env: Record<string, string> = { ...jobEnvFor(ctx, jobDef) }
  for (const e of oidc?.env ?? []) env[e.slice(0, e.indexOf('='))] = e.slice(e.indexOf('=') + 1)

  const failedEnv = async (failed: boolean, text: string, stepEnv?: Record<string, string>) =>
    conditionHolds(text, await conditionContext(ctx, jobDef, { ...env, ...(stepEnv ?? {}) }, text, failed))
  const steps: PlacedStep[] = []
  for (const [index, raw] of jobDef.steps.entries()) {
    const step: PipelineStep = { ...raw, with: expandStepTemplates(raw.with, { sha: ctx.ref, branch: ctx.branch }) }
    const script = builtinScript(step)
    steps.push({
      index,
      name: state.steps[index]!.name,
      kind: step.uses === 'checkout' ? 'checkout' : 'shell',
      script: step.timeoutSeconds ? withStepWatchdog(script, step.timeoutSeconds) : script,
      env: step.env ?? {},
      runIfOk: step.if ? await failedEnv(false, step.if, step.env) : true,
      runIfFailed: step.if ? await failedEnv(!step.always, step.if, step.env) : runsAfterFailure(step),
      tolerate: mayTolerateFailure(step),
      attempts: step.retry?.attempts ?? 1,
      backoffSeconds: step.retry?.backoffSeconds ?? 0,
    })
  }

  const prefix = `pipeline-placement/${ctx.run.id}/${jobDef.id}`
  const ttl = Math.ceil(config.PIPELINE_JOB_TIMEOUT_MS / 1000) + 300
  try {
    if (steps.some((s) => s.kind === 'checkout')) {
      await putStream(`${prefix}/source.tar.gz`, await ctx.driver.downloadArchive(ctx.project.repo, ctx.ref), 'application/gzip')
    }
    await putObject(`${prefix}/env`, Buffer.from(envFile(env)), 'text/plain')
    const program = buildPlacedProgram({
      runId: ctx.run.id,
      jobId: jobDef.id,
      image,
      gpus: placement.gpus,
      sourceUrl: steps.some((s) => s.kind === 'checkout') ? await signedGetUrl(`${prefix}/source.tar.gz`, { expiresIn: ttl }) : '',
      envUrl: await signedGetUrl(`${prefix}/env`, { expiresIn: ttl }),
      envNames: Object.keys(env),
      steps,
    })
    if (Buffer.byteLength(program) > MAX_PROGRAM_BYTES) {
      return fail(`placement: this job's steps add up to more than ${MAX_PROGRAM_BYTES / 1000} KB of script — move the long ones into a file in the repository`)
    }
    if (await ctx.isCanceled()) {
      state.status = 'canceled'
      return
    }
    state.steps.forEach((s) => (s.status = 'running'))
    let issued
    try {
      // actor is the pipeline, not a person: the kill-switch is meant to stop robots
      issued = await issueCommand({
        redis: redis(),
        workspaceId: ctx.project.workspaceId,
        nodeId: node.id,
        action: 'run-script',
        params: { script: program, shell: 'bash' },
        actor: { type: 'rule', id: ctx.project.id },
        approvedBy: approval.approvedBy,
        timeoutMs: config.PIPELINE_JOB_TIMEOUT_MS,
      })
    } catch (err) {
      return fail(`placement: ${node.name} refused the job — ${(err as Error).message}`)
    }
    logger.write(jobDef.id, '', 'system', `dispatched as command ${issued.row.id} — the output arrives when the job finishes`)
    const result = await awaitCommandResult(issued.row.id, Math.ceil(config.PIPELINE_JOB_TIMEOUT_MS / 1000) + 60)
    const outcome = parsePlacedOutput(result.stdout ?? '')
    for (const line of outcome.lines.slice(0, config.PIPELINE_LOG_MAX_LINES)) {
      logger.write(jobDef.id, line.step >= 0 ? (state.steps[line.step]?.name ?? '') : '', 'stdout', line.text.slice(0, 8192))
    }
    for (const line of (result.stderr ?? '').split('\n')) if (line.trim()) logger.write(jobDef.id, '', 'stderr', line.slice(0, 8192))
    const now = nowIso()
    let failed = false
    for (const [index, step] of state.steps.entries()) {
      const got = outcome.steps.get(index)
      step.finishedAt = now
      if (!got) {
        step.status = 'skipped'
        continue
      }
      step.status = got.status
      if (got.exitCode !== undefined) step.exitCode = got.exitCode
      if (got.attempts !== undefined && (steps[index]?.attempts ?? 1) > 1) step.attempts = got.attempts
      if (got.status === 'error') {
        if (steps[index]?.tolerate) step.tolerated = true
        else failed = true
      }
    }
    if (outcome.fatal) {
      logger.write(jobDef.id, '', 'stderr', `on ${node.name}: ${outcome.fatal}`)
      failed = true
    }
    if (result.status !== 'ok' && outcome.steps.size === 0) {
      logger.write(jobDef.id, '', 'stderr', `on ${node.name}: command ${result.status}${result.exitCode !== null ? ` (exit ${result.exitCode})` : ''}`)
      failed = true
    }
    state.status = failed ? 'error' : 'success'
  } finally {
    await Promise.all([deleteObject(`${prefix}/source.tar.gz`).catch(() => {}), deleteObject(`${prefix}/env`).catch(() => {})])
  }
}

/** Where a job's OIDC token is written — what `AWS_WEB_IDENTITY_TOKEN_FILE` points at. */
export const OIDC_TOKEN_PATH = '/workspace/.ibrahim/oidc-token'

/**
 * The environment a job's token names: the one its own `deploy` step ships to,
 * and nothing otherwise — a test job on `main` must not hold the identity a
 * production trust policy was written for just because main deploys there.
 */
function jobEnvironment(ctx: JobContext, jobDef: RunJob): string | null {
  const deploy = jobDef.steps.find((s) => s.uses === 'deploy')
  if (!deploy) return null
  if (ctx.target) return ctx.target.environment
  return stepEnvironment(deploy, (ctx.project.branchRules as BranchRule[] | null) ?? [], ctx.branch)
}

/**
 * G11 — mint this job's token when it asked for one. Null = not asked; an error
 * fails the job, because a job that needs cloud credentials and runs without
 * them fails later, somewhere less obvious.
 */
export async function jobOidc(
  ctx: JobContext,
  jobDef: RunJob,
): Promise<{ token: string; env: string[] } | { error: string } | null> {
  if (!jobDef.oidc) return null
  const refusal = oidcRefusal({ trigger: ctx.run.trigger, commit: ctx.commit })
  if (refusal) return { error: refusal }
  const opts = typeof jobDef.oidc === 'object' ? jobDef.oidc : {}
  const audience = opts.audience === undefined ? [config.PIPELINE_OIDC_DEFAULT_AUDIENCE] : Array.isArray(opts.audience) ? opts.audience : [opts.audience]
  try {
    const minted = await mintOidcToken({
      repo: ctx.project.repo,
      ref: ctx.branch,
      trigger: ctx.run.trigger,
      environment: jobEnvironment(ctx, jobDef),
      audience,
      sha: ctx.ref,
      workspaceId: ctx.project.workspaceId,
      projectId: ctx.project.id,
      runId: ctx.run.id,
      runNumber: ctx.run.number,
      jobId: jobDef.id,
      ttlSeconds: Math.ceil(config.PIPELINE_JOB_TIMEOUT_MS / 1000),
    })
    ctx.logger.addSecret(minted.token)
    ctx.logger.write(jobDef.id, '', 'system', `oidc: token for ${minted.claims.sub} (aud ${audience.join(', ')}), valid until ${minted.expiresAt}`)
    await writeAudit({
      workspaceId: ctx.project.workspaceId,
      actorId: null,
      action: 'pipeline.oidc_token',
      resourceType: 'project',
      resourceId: ctx.project.id,
      metadata: { runId: ctx.run.id, jobId: jobDef.id, sub: minted.claims.sub, aud: audience, expiresAt: minted.expiresAt },
    }).catch(() => {})
    const env = [`IBRAHIM_OIDC_TOKEN=${minted.token}`, `IBRAHIM_OIDC_TOKEN_FILE=${OIDC_TOKEN_PATH}`, `IBRAHIM_OIDC_ISSUER=${oidcIssuer()}`]
    if (opts.awsRoleArn) {
      // what every AWS SDK and the CLI read for web-identity credentials
      env.push(
        `AWS_ROLE_ARN=${opts.awsRoleArn}`,
        `AWS_WEB_IDENTITY_TOKEN_FILE=${OIDC_TOKEN_PATH}`,
        `AWS_ROLE_SESSION_NAME=ibrahim-${ctx.run.number}-${jobDef.id}`.slice(0, 64),
      )
    }
    return { token: minted.token, env }
  } catch (err) {
    return { error: `could not mint a token: ${(err as Error).message}` }
  }
}

export function oidcTokenArchive(token: string): Readable {
  const pack = tarStream.pack()
  pack.entry({ name: '.ibrahim/', type: 'directory', mode: 0o755 })
  // readable by a non-root image user; it lives only as long as this container
  pack.entry({ name: '.ibrahim/oidc-token', mode: 0o644 }, token)
  pack.finalize()
  return pack as unknown as Readable
}

/** G9 — the job's env as a condition reads it: secrets, CI vars, matrix / node values. */
function jobEnvFor(ctx: JobContext, jobDef: RunJob): Record<string, string> {
  const out: Record<string, string> = { ...ctx.secrets, CI: 'true', IBRAHIM_RUN_ID: ctx.run.id, IBRAHIM_SHA: ctx.ref, IBRAHIM_BRANCH: ctx.branch ?? '' }
  for (const e of groupEnv(jobDef.group)) out[e.slice(0, e.indexOf('='))] = e.slice(e.indexOf('=') + 1)
  return out
}

async function conditionContext(
  ctx: JobContext,
  _jobDef: RunJob,
  env: Record<string, string>,
  text: string,
  failed: boolean,
): Promise<ConditionContext> {
  const tagBuild = ctx.run.trigger === 'tag'
  return {
    branch: tagBuild ? null : ctx.branch,
    tag: tagBuild ? ctx.branch : null,
    trigger: ctx.run.trigger,
    env,
    changedFiles: text.includes('changed(') ? await ctx.changedList() : null,
    failed,
  }
}

/**
 * Everything a job container needs before its first step: the PR cache seed
 * (G1), this job's workspace slot, and the files upstream jobs persisted
 * (G12). False = the job cannot start; the reason is already logged.
 */
async function prepareJobContainer(
  ctx: JobContext,
  jobDef: PipelineJob,
  container: Docker.Container,
  cachePrepare: string | null,
): Promise<boolean> {
  const { logger } = ctx
  if (cachePrepare) {
    const started = Date.now()
    const res = await execSetup(container, cachePrepare, { user: '0' })
    // a seed that could not be copied is a slower build, never a failed one
    logger.write(
      jobDef.id,
      '',
      'system',
      res.exitCode === 0
        ? `dependency cache: seeded in ${((Date.now() - started) / 1000).toFixed(1)}s`
        : `dependency cache: could not seed (${res.output || `exit ${res.exitCode}`}) — building cold`,
    )
  }
  if (!ctx.workspace) return true
  const prepare = workspacePrepareScript(jobDef)
  if (prepare) {
    const res = await execSetup(container, prepare, { user: '0' })
    if (res.exitCode !== 0) {
      logger.write(jobDef.id, '', 'stderr', `workspace: could not prepare (${res.output || `exit ${res.exitCode}`})`)
      return false
    }
  }
  const attach = attachScript(ctx.def, jobDef)
  if (attach) {
    const res = await execSetup(container, attach.script)
    if (res.exitCode !== 0) {
      logger.write(jobDef.id, '', 'stderr', `workspace: could not attach (${res.output || `exit ${res.exitCode}`})`)
      return false
    }
    logger.write(jobDef.id, '', 'system', `workspace: attached files persisted by ${attach.from.join(', ')}`)
  }
  return true
}

/** G12 — copy this job's `persist` paths into the run's workspace. */
async function persistJobWorkspace(ctx: JobContext, jobDef: PipelineJob, container: Docker.Container): Promise<boolean> {
  const script = persistScript(jobDef)
  if (!script || !ctx.workspace) return true
  const res = await execSetup(container, script)
  if (res.exitCode !== 0) {
    ctx.logger.write(jobDef.id, '', 'stderr', `workspace: ${res.output || `could not persist (exit ${res.exitCode})`}`)
    return false
  }
  ctx.logger.write(jobDef.id, '', 'system', `workspace: persisted ${jobDef.persist.join(', ')}`)
  return true
}

/**
 * PLAN_6 A2: one timeline event per meaningful step. Only builtin steps are
 * reported — a repo with fifteen shell steps should not produce fifteen timeline
 * rows, and §33's phases are about install/test/package/deploy, not about scripts.
 */
async function emitStepEvent(
  ctx: JobContext,
  jobDef: PipelineJob,
  stepDef: PipelineStep,
  state: StepState,
  ok: boolean,
  error?: string,
): Promise<void> {
  const named = stepDef.uses ?? (stepDef.name ? 'run' : undefined)
  if (!named) return
  const durationMs =
    state.startedAt && state.finishedAt
      ? new Date(state.finishedAt).getTime() - new Date(state.startedAt).getTime()
      : null
  await emitForProject(ctx.project.id, {
    runId: ctx.run.id,
    type: ok ? `Step:${state.name}` : `StepFailed:${state.name}`,
    phase: ok ? phaseForStep(stepDef.uses) : 'failed',
    status: ok ? 'success' : 'failed',
    message: ok ? (stepDef.name ?? state.name) : (error ?? `${state.name} failed`),
    durationMs,
    data: { jobId: jobDef.id, uses: stepDef.uses ?? null, exitCode: state.exitCode ?? null },
  })
}

/**
 * PLAN_11 R1 §43 — builtins that execute on the HOST rather than inside the job
 * container. They get no in-container watchdog, so their timeout is the
 * host-side race alone.
 */
export const HOST_SIDE_STEPS: ReadonlySet<string> = new Set([
  'checkout',
  'upload-artifact',
  'docker-build',
  'docker-push',
  'test-report',
  'http-test',
  'deploy',
  'scan',
  'publish-static',
  'load-test',
  'security-gate',
  'test-split',
])
const runsInShell = (step: PipelineStep): boolean => step.uses === undefined || !HOST_SIDE_STEPS.has(step.uses)

/**
 * PLAN_11 R1 §43 — the attempt loop. One flaky integration test should cost one
 * step, not a re-run of the whole pipeline, and the count is recorded so the run
 * row can say "passed on retry 2" rather than just "passed".
 */
async function runStepWithPolicy(
  ctx: JobContext,
  jobDef: RunJob,
  container: Docker.Container,
  stepDef: PipelineStep,
  stepId: string,
  state: StepState,
): Promise<boolean> {
  const attempts = stepDef.retry?.attempts ?? 1
  const backoffSeconds = stepDef.retry?.backoffSeconds ?? 0
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempts > 1) state.attempts = attempt
    const ok = await runStepAttempt(ctx, jobDef, container, stepDef, stepId, state)
    if (ok) {
      if (attempt > 1) ctx.logger.write(jobDef.id, stepId, 'system', `passed on retry ${attempt - 1}`)
      return true
    }
    // a canceled run must not spend its remaining attempts finding that out again
    if (await ctx.isCanceled()) return false
    if (attempt < attempts) {
      ctx.logger.write(
        jobDef.id,
        stepId,
        'system',
        `attempt ${attempt} of ${attempts} failed — retrying${backoffSeconds > 0 ? ` in ${backoffSeconds}s` : ''}`,
      )
      if (backoffSeconds > 0) await sleep(backoffSeconds * 1000)
    }
  }
  return false
}

/**
 * One attempt, bounded by `timeoutSeconds`. Shell steps also carry an
 * in-container watchdog (see `withStepWatchdog`) so the process actually dies;
 * this race is what bounds a HOST-side builtin, and the backstop if the
 * watchdog itself never fires.
 */
async function runStepAttempt(
  ctx: JobContext,
  jobDef: RunJob,
  container: Docker.Container,
  stepDef: PipelineStep,
  stepId: string,
  state: StepState,
): Promise<boolean> {
  const seconds = stepDef.timeoutSeconds
  if (!seconds) return runStep(ctx, jobDef, container, stepDef, stepId, state)
  // shell steps kill themselves at `seconds`; give that a moment to be the one
  // that reports, so the log says what the step did rather than that we gave up
  const graceMs = runsInShell(stepDef) ? 5_000 : 0
  let timer: NodeJS.Timeout | undefined
  const expiry = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), seconds * 1000 + graceMs)
  })
  try {
    const result = await Promise.race([
      runStep(ctx, jobDef, container, stepDef, stepId, state) as Promise<boolean | 'timeout'>,
      expiry,
    ])
    if (result === 'timeout') {
      ctx.logger.write(jobDef.id, stepId, 'stderr', `step timed out after ${seconds}s`)
      state.exitCode = 124
      return false
    }
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * How long a docker build may move no context bytes, or hold a delivered
 * context without a word, before it is called dead rather than slow.
 */
const BUILD_CONTEXT_STALL_MS = 5 * 60_000

/** Returns false on nonzero exit. */
async function runStep(
  ctx: JobContext,
  jobDef: RunJob,
  container: Docker.Container,
  rawStep: PipelineStep,
  stepId: string,
  state: StepState,
): Promise<boolean> {
  const { logger } = ctx
  // §A2: {version}/{sha}/{branch} in `with` resolve here, so a generated pipeline
  // can name the image tag it builds without the definition being rewritten per run
  const stepDef: PipelineStep = {
    ...rawStep,
    with: expandStepTemplates(rawStep.with, { sha: ctx.ref, branch: ctx.branch }),
  }

  // G8 — `resolvePipelineDef` expands library references; one reaching here
  // would otherwise run as an empty shell script and pass
  if (isLibraryRef(stepDef.uses)) {
    logger.write(jobDef.id, stepId, 'stderr', `${stepDef.uses} was not expanded — this is a platform bug, not your pipeline`)
    return false
  }

  // host-side built-ins: no shell involved
  switch (stepDef.uses) {
    case 'checkout': {
      logger.write(jobDef.id, stepId, 'system', `checkout ${ctx.project.repo}@${ctx.ref.slice(0, 7)}`)
      const archive = await ctx.driver.downloadArchive(ctx.project.repo, ctx.ref)
      const gunzip = createGunzip()
      const repacked = stripTarPrefix(gunzip)
      const put = container.putArchive(repacked, { path: '/workspace' })
      await Promise.all([pump(archive, gunzip), put])
      state.exitCode = 0
      return true
    }
    case 'upload-artifact': {
      const w = (stepDef.with ?? {}) as Record<string, unknown>
      const name = typeof w.name === 'string' ? w.name : `artifact-${ctx.artifactRefs.length + 1}`
      const path = typeof w.path === 'string' ? w.path : '/workspace'
      logger.write(jobDef.id, stepId, 'system', `uploading artifact "${name}" from ${path}`)
      const tar = (await container.getArchive({ path })) as unknown as Readable
      const uploaded = await uploadArtifact(ctx.run.id, name, tar)
      ctx.artifactRefs.push(uploaded.key)
      // PLAN_11 R2 §21 — the record, with the checksum of the bytes that just
      // went past. A failure to record it must not lose the artifact itself.
      await recordArtifact({
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        runId: ctx.run.id,
        name,
        uploaded,
      }).catch((err) => logger.write(jobDef.id, stepId, 'system', `could not record the artifact: ${(err as Error).message}`))
      logger.write(jobDef.id, stepId, 'system', `sha256:${uploaded.sha256}`)
      await emitForProject(ctx.project.id, {
        runId: ctx.run.id,
        type: 'ArtifactCreated',
        phase: 'packaging',
        status: 'success',
        message: `${name} (${Math.max(1, Math.round(uploaded.sizeBytes / 1024))} KB)`,
        data: { jobId: jobDef.id, name, sha256: uploaded.sha256, sizeBytes: uploaded.sizeBytes, key: uploaded.key },
      })
      state.exitCode = 0
      return true
    }
    case 'docker-build': {
      const w = (stepDef.with ?? {}) as Record<string, unknown>
      const tag = typeof w.tags === 'string' ? w.tags : Array.isArray(w.tags) ? String(w.tags[0]) : `${ctx.project.slug}:${ctx.ref.slice(0, 7)}`
      logger.write(jobDef.id, stepId, 'system', `docker build → ${tag}`)
      // `with.context` — a folder of the checkout to build from, for a Dockerfile
      // written to be built inside its own directory (`COPY requirements.txt .`).
      // Normalized before it reaches a path: no `..`, no absolute escape.
      const sub = (typeof w.context === 'string' ? w.context : '')
        .split('/')
        .filter((seg) => seg && seg !== '.')
      if (sub.includes('..')) {
        logger.write(jobDef.id, stepId, 'stderr', 'docker-build: `with.context` must stay inside the checkout')
        return false
      }
      if (sub.length > 0) logger.write(jobDef.id, stepId, 'system', `build context: ${sub.join('/')}`)
      // docs/CI_GAPS.md G2 — layer cache in the image's own registry. A pull
      // request reads it and never writes it: a PR must not be able to plant
      // layers a release build will then start from.
      const cacheRef = layerCacheEnabled(w) ? cacheRefFor(tag, w.cacheRef) : null
      const writesCache = cacheRef !== null && ctx.run.trigger !== 'pr'
      if (!cacheRef && layerCacheEnabled(w)) {
        logger.write(jobDef.id, stepId, 'system', `layer cache: ${tag} names no registry — only this Docker host's own cache applies`)
      }
      const registryAuth = ctx.secrets.REGISTRY_PASSWORD
        ? {
            username: ctx.secrets.REGISTRY_USERNAME ?? (w.username as string | undefined) ?? '',
            password: ctx.secrets.REGISTRY_PASSWORD,
            serveraddress: ctx.secrets.REGISTRY_SERVER ?? (w.registry as string | undefined) ?? '',
          }
        : undefined
      // The classic builder, never BuildKit (`version: '2'`): over the Engine API
      // BuildKit resolves base images through a client gRPC session (`/session`)
      // that dockerode never opens, so every FROM failed with "no active session
      // … context deadline exceeded". The classic builder reuses layers from a
      // `cachefrom` image only when it is present locally, so the cache is
      // pulled first — a missing or unreadable one is a slower build, never a
      // failed one.
      let cacheReady = false
      if (cacheRef) {
        try {
          const { repo, tag: cacheTag } = splitRef(cacheRef)
          await followDockerStream(
            await docker().pull(`${repo}:${cacheTag}`, registryAuth ? { authconfig: registryAuth } : {}),
          )
          cacheReady = true
          logger.write(jobDef.id, stepId, 'system', `layer cache: from ${cacheRef}${writesCache ? '' : ' (read only — pull request)'}`)
        } catch (err) {
          logger.write(jobDef.id, stepId, 'system', `layer cache: ${cacheRef} not available yet (${(err as Error).message.split('\n')[0]}) — building without it`)
        }
      }
      // One build attempt. Re-entrant: the context is re-read from the job
      // container each time, because the daemon consumes the stream it is sent.
      //   cached   — the normal build: `cachefrom` the `:buildcache` when it was pulled
      //   no-cache — `nocache`, after the daemon's own image store refused a
      //              cached layer; the local cache would hit the same record
      // the job timeout counts from when the build gets the Docker host, not
      // from when it started waiting for it
      let stepStartedAt = Date.now()
      const jobClock = ctx.deadlines.get(jobDef.id)
      // pipelines/dockerignore.ts — the docker CLI filters the context before it
      // sends it and the daemon never does; we are the CLI here, so a
      // `.dockerignore` at the context root is applied while the context streams.
      const dockerfileName = typeof w.dockerfile === 'string' ? w.dockerfile : 'Dockerfile'
      const keep = contextFilter(
        await readFileFromContainer(container, ['/workspace', ...sub, '.dockerignore'].join('/'), 256 * 1024),
        dockerfileName,
      )
      const buildOnce = async (mode: 'cached' | 'no-cache'): Promise<'built' | 'stopped'> => {
        const workspace = (await container.getArchive({
          path: ['/workspace', ...sub].join('/'),
        })) as unknown as Readable
        // getArchive roots entries at the folder's own name ("workspace/", "backend/")
        let skippedEntries = 0
        let skippedBytes = 0
        const brokenLinks: string[] = []
        const context = stripTarPrefix(
          workspace,
          keep
            ? {
                keep,
                onSkip: (_path, size) => {
                  skippedEntries++
                  skippedBytes += size
                },
                onBrokenLink: (path) => {
                  brokenLinks.push(path)
                },
              }
            : {},
        )
        // The daemon says nothing until it holds the WHOLE context, and the context
        // is the checkout as the build left it (node_modules included) crossing the
        // link to the Docker host. Unmetered, a slow transfer and a dead one are the
        // same silent log line — and since this step runs on the host, killing the
        // job container (what cancel and the job timeout do) never ended it.
        let sentBytes = 0
        let lastByteAt = Date.now()
        let contextSent = false
        let daemonAnswered = false
        const sentMb = () => `${(sentBytes / 1_048_576).toFixed(1)} MB`
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            sentBytes += chunk.length
            lastByteAt = Date.now()
            done(null, chunk)
          },
          flush(done) {
            contextSent = true
            if (keep) {
              logger.write(
                jobDef.id,
                stepId,
                'system',
                `.dockerignore left out ${skippedEntries} entr${skippedEntries === 1 ? 'y' : 'ies'} (${(skippedBytes / 1_048_576).toFixed(1)} MB)`,
              )
              if (brokenLinks.length > 0) {
                logger.write(
                  jobDef.id,
                  stepId,
                  'system',
                  `.dockerignore: ${brokenLinks.length} hard link(s) dropped because the file they point at is ignored (${brokenLinks.slice(0, 3).join(', ')}${brokenLinks.length > 3 ? ', …' : ''})`,
                )
              }
            }
            logger.write(jobDef.id, stepId, 'system', `build context sent (${sentMb()}) — waiting for the Docker host`)
            done()
          },
        })
        workspace.on('error', (err) => meter.destroy(err))
        context.on('error', (err) => meter.destroy(err))
        context.pipe(meter)

        const abort = new AbortController()
              let stopReason: string | null = null
        let rejectStopped: (err: Error) => void = () => {}
        const stopped = new Promise<never>((_, reject) => {
          rejectStopped = reject
        })
        stopped.catch(() => {})
        const stop = (reason: string) => {
          if (stopReason) return
          stopReason = reason
          abort.abort()
          meter.destroy()
          rejectStopped(new Error(reason))
        }
        const watch = setInterval(() => {
          if (!daemonAnswered) {
            if (!contextSent) logger.write(jobDef.id, stepId, 'system', `sending build context… ${sentMb()}`)
            const quietMs = Date.now() - lastByteAt
            if (quietMs > BUILD_CONTEXT_STALL_MS) {
              return stop(
                contextSent
                  ? `the Docker host accepted the build context (${sentMb()}) and then said nothing for ${Math.round(quietMs / 1000)}s`
                  : `build context stalled at ${sentMb()} — no data reached the Docker host for ${Math.round(quietMs / 1000)}s`,
              )
            }
          }
          // the job's own clock when there is one (it already leaves the queue
          // for the Docker host out); else a full timeout from getting the host
          if (jobClock ? jobClock.remaining() <= 0 : Date.now() - stepStartedAt > config.PIPELINE_JOB_TIMEOUT_MS) {
            return stop(`docker build stopped — past the job timeout (${config.PIPELINE_JOB_TIMEOUT_MS}ms)`)
          }
          void ctx.isCanceled().then((canceled) => {
            if (canceled) stop('docker build stopped — the run was canceled')
          })
        }, 10_000)
        try {
          const stream = await Promise.race([
            docker().buildImage(meter as never, {
              t: tag,
              dockerfile: dockerfileName,
              abortSignal: abort.signal,
              ...(mode === 'cached' && cacheReady && cacheRef ? { cachefrom: [cacheRef] } : {}),
              ...(mode === 'no-cache' ? { nocache: true } : {}),
            } as Docker.ImageBuildOptions),
            stopped,
          ])
          await Promise.race([
            followDockerStream(
              stream,
              (event) => {
                daemonAnswered = true
                if (event.stream?.trim()) logger.write(jobDef.id, stepId, 'stdout', event.stream.trim())
              },
            ),
            stopped,
          ])
        } catch (err) {
          if (!stopReason) throw err
          logger.write(jobDef.id, stepId, 'stderr', stopReason)
          return 'stopped'
        } finally {
          clearInterval(watch)
        }
        return 'built'
      }

      // Take the Docker host in turns (pipelines/buildlock.ts): parallel classic
      // builds restoring the same cached layer can corrupt its image store.
      // The job's timeout clock stops while it queues — waiting is not work.
      jobClock?.pause()
      const slot = await acquireBuildSlot({
        redis: redis(),
        slots: config.PIPELINE_DOCKER_BUILD_SLOTS,
        maxWaitMs: config.PIPELINE_DOCKER_SLOT_WAIT_MS,
        isCanceled: () => ctx.isCanceled(),
        onWait: (waitedMs, first) =>
          logger.write(
            jobDef.id,
            stepId,
            'system',
            first
              ? 'waiting for the Docker host — another build is using it'
              : `still waiting for the Docker host (${Math.round(waitedMs / 1000)}s)`,
          ),
        onLockError: (err) =>
          logger.write(jobDef.id, stepId, 'system', `build lock unavailable (${err.message.split('\n')[0]}) — building without it`),
      }).finally(() => jobClock?.resume())
      if (!slot.acquired) {
        logger.write(
          jobDef.id,
          stepId,
          'stderr',
          slot.reason === 'canceled'
            ? 'docker build stopped — the run was canceled while waiting for the Docker host'
            : `docker build stopped — waited ${Math.round(slot.waitedMs / 1000)}s for the Docker host and it never freed up (limit: PIPELINE_DOCKER_SLOT_WAIT_MS)`,
        )
        return false
      }
      if (slot.waitedMs >= 1_000) logger.write(jobDef.id, stepId, 'system', `got the Docker host after ${Math.round(slot.waitedMs / 1000)}s`)
      stepStartedAt = Date.now()
      try {
        let outcome: 'built' | 'stopped'
        try {
          outcome = await buildOnce('cached')
        } catch (err) {
          if (!isCorruptLayerCacheError(err)) throw err
          logger.write(
            jobDef.id,
            stepId,
            'system',
            `layer cache: the Docker host's image store refused a cached layer (${(err as Error).message.split('\n')[0]}) — building again without any cache. ` +
              'The host still holds the broken record: prune its dangling images and build cache to make cached builds fast again.',
          )
          outcome = await buildOnce('no-cache')
        }
        if (outcome === 'stopped') return false
        // a built-but-unpushed tag is still the best reference we have; a push
        // below will overwrite it with one another machine can actually pull
        ctx.images.ref = tag
        if (cacheRef && writesCache) {
          // a cache that could not be named is a slower next build, never a failed one
          await docker()
            .getImage(tag)
            .tag(splitRef(cacheRef))
            .then(() => {
              ctx.layerCache.ref = cacheRef
            })
            .catch((err) => logger.write(jobDef.id, stepId, 'system', `layer cache: could not tag ${cacheRef} (${(err as Error).message})`))
        }
      } finally {
        await slot.held.release()
      }
      state.exitCode = 0
      return true
    }
    case 'docker-push': {
      const w = (stepDef.with ?? {}) as Record<string, unknown>
      const tag = typeof w.tags === 'string' ? w.tags : Array.isArray(w.tags) ? String(w.tags[0]) : ''
      if (!tag) {
        logger.write(jobDef.id, stepId, 'stderr', 'docker-push: `with.tags` is required')
        return false
      }
      logger.write(jobDef.id, stepId, 'system', `docker push ${tag}`)
      // registry creds come from project secrets (REGISTRY_USERNAME/PASSWORD/SERVER)
      const authconfig = ctx.secrets.REGISTRY_PASSWORD
        ? {
            username: ctx.secrets.REGISTRY_USERNAME ?? (w.username as string | undefined) ?? '',
            password: ctx.secrets.REGISTRY_PASSWORD,
            serveraddress: ctx.secrets.REGISTRY_SERVER ?? (w.registry as string | undefined) ?? '',
          }
        : undefined
      const stream = await docker().getImage(tag).push(authconfig ? { authconfig } : {})
      await followDockerStream(stream)
      // PLAN_11 §21: prefer a content address. After a push the local image
      // carries a RepoDigest — that is the immutable identity of the artifact,
      // and the tag is only the name someone happened to give it.
      ctx.images.ref = tag
      const digest = await docker()
        .getImage(tag)
        .inspect()
        .then((info) => (info.RepoDigests ?? []).map((d) => d.split('@')[1]).find(Boolean) ?? null)
        .catch(() => null)
      if (digest) {
        ctx.images.digest = digest
        logger.write(jobDef.id, stepId, 'system', `digest ${digest}`)
      }
      // PLAN_11 R2 §42 — sign the digest when the workspace stores a key. A
      // workspace that has not opted in is untouched; one that HAS opted in
      // fails the step rather than shipping an unsigned image quietly.
      ctx.signature.value = await signImage({
        workspaceId: ctx.project.workspaceId,
        imageRef: tag,
        digest,
        registry: ctx.secrets.REGISTRY_PASSWORD
          ? {
              server: ctx.secrets.REGISTRY_SERVER ?? (w.registry as string | undefined) ?? '',
              username: ctx.secrets.REGISTRY_USERNAME ?? (w.username as string | undefined) ?? '',
              password: ctx.secrets.REGISTRY_PASSWORD,
            }
          : null,
        labels: { 'ibrahim.pipeline-run': ctx.run.id, 'ibrahim.job': jobDef.id },
        onLog: (stream, line) => logger.write(jobDef.id, stepId, stream, line),
      })
      if (ctx.signature.value) logger.write(jobDef.id, stepId, 'system', `signed ${ctx.signature.value.digest}`)
      // G2 — the layer cache goes up after the image it came from, best-effort:
      // a registry that refuses the cache tag has still received the release
      if (ctx.layerCache.ref) {
        const cacheRef = ctx.layerCache.ref
        ctx.layerCache.ref = null
        try {
          await followDockerStream(await docker().getImage(cacheRef).push(authconfig ? { authconfig } : {}))
          logger.write(jobDef.id, stepId, 'system', `layer cache: pushed ${cacheRef}`)
        } catch (err) {
          logger.write(jobDef.id, stepId, 'system', `layer cache: could not push ${cacheRef} (${(err as Error).message}) — the next build starts colder`)
        }
      }
      state.exitCode = 0
      return true
    }
    // PLAN_11 §17 — read the reports the test command left on disk. Kept
    // separate from running the tests so it still runs (and still explains
    // itself) when the test command exited non-zero.
    case 'test-report': {
      const cfg = parseTestReportConfig(stepDef.with as Record<string, unknown> | undefined)
      const { summary, files } = await collectTestReport(container, cfg, (line) =>
        logger.write(jobDef.id, stepId, 'system', line),
      )
      if (files.length === 0) {
        const message = `no test reports matched ${cfg.path}`
        logger.write(jobDef.id, stepId, cfg.allowMissing ? 'system' : 'stderr', message)
        state.exitCode = cfg.allowMissing ? 0 : 1
        return cfg.allowMissing
      }
      logger.write(jobDef.id, stepId, 'system', `parsed ${files.length} report file(s) from ${cfg.path}`)
      logger.write(jobDef.id, stepId, 'stdout', describeSummary(summary))
      for (const failure of summary.failures) {
        const where = failure.classname ? `${failure.classname}.${failure.name}` : failure.name
        logger.write(jobDef.id, stepId, 'stderr', `✗ ${where} — ${failure.message.split('\n')[0] ?? ''}`)
      }
      state.tests = {
        total: summary.total,
        passed: summary.passed,
        failed: summary.failed,
        skipped: summary.skipped,
        durationMs: summary.durationMs,
      }
      await recordTestRun({
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        runId: ctx.run.id,
        jobId: jobDef.id,
        stepName: stepId,
        reportPath: cfg.path,
        summary,
      }).catch((err) => logger.write(jobDef.id, stepId, 'system', `could not store test results: ${(err as Error).message}`))

      // PLAN_11 R1 §44 — TestCompleted. The counts already exist here; the event
      // is what lets the timeline (and anything subscribed to it) know the test
      // stage produced numbers, pass or fail.
      await emitForProject(ctx.project.id, {
        runId: ctx.run.id,
        type: 'TestCompleted',
        phase: 'testing',
        status: summary.failed > 0 ? 'failed' : 'success',
        message: describeSummary(summary),
        durationMs: summary.durationMs,
        data: {
          jobId: jobDef.id,
          step: stepId,
          total: summary.total,
          passed: summary.passed,
          failed: summary.failed,
          skipped: summary.skipped,
        },
      })

      // §20: a failing required test stage stops everything downstream
      const failing = cfg.failOnError && summary.failed > 0
      state.exitCode = failing ? 1 : 0
      return !failing
    }

    // docs/CI_GAPS.md G6 — this node's share of the test files. Host-side so it
    // needs nothing installed in the runner image; the next step reads the list
    // from $IBRAHIM_TEST_FILES (`npx jest $(cat $IBRAHIM_TEST_FILES)`).
    case 'test-split': {
      const cfg = parseTestSplitConfig(stepDef.with as Record<string, unknown> | undefined)
      if ('error' in cfg) {
        logger.write(jobDef.id, stepId, 'stderr', cfg.error)
        return false
      }
      const node = jobDef.group?.node ?? { index: 0, total: 1 }
      const listing = await execSetup(container, LIST_FILES_SCRIPT, { maxOutput: 8 * 1024 * 1024 })
      const files = parseFileListing(listing.output, cfg.globs)
      // zero files is a typo in the glob, and a green build that ran no tests
      if (files.length === 0) {
        logger.write(jobDef.id, stepId, 'stderr', `test-split: no file in the checkout matches ${cfg.globs.join(', ')}`)
        state.exitCode = 1
        return false
      }
      // timings recorded BEFORE this run: a sibling node's report from this run
      // may or may not have landed yet, and every node must split identically
      const timings = await loadFileTimings(ctx.project.id, ctx.run.id, ctx.run.createdAt).catch(() => ({}))
      const plan = planSplit(files, timings, node.total)
      const mine = plan.nodes[node.index]!
      // docs/CI_GAPS.md B1 — the partition above is fixed; impact only ORDERS
      // this node's slice, and a second list holds just the impacted files
      const impact = cfg.impact
        ? await (async () => {
            const [listing, history, production] = await Promise.all([
              ctx.changedListing(),
              loadImpactHistory(ctx.project.id, ctx.run.id, ctx.run.createdAt).catch(() => []),
              productionFiles(ctx.project.workspaceId, ctx.project.id),
            ])
            return { plan: planImpact(mine.files, listing.files, history, production), note: listing.note }
          })().catch(() => null)
        : null
      const ordered = impact ? impact.plan.ordered : mine.files
      await container.putArchive(sliceArchive(ordered, impact ? impact.plan.impacted.map((i) => i.path) : []), { path: '/workspace' })
      const expected = plan.basis === 'size' ? null : mine.expectedMs
      logger.write(
        jobDef.id,
        stepId,
        'system',
        `node ${node.index + 1}/${node.total}: ${mine.files.length} of ${files.length} file(s)` +
          (expected !== null ? `, ~${describeMs(expected)} expected` : '') +
          (plan.basis === 'size'
            ? ' — no recorded timings yet, balanced by file size (a `test-report` step records them)'
            : plan.basis === 'timings+size'
              ? ` — ${mine.estimated} file(s) without a recorded time, weighed by size`
              : ''),
      )
      if (node.total > 1 && plan.basis !== 'size') {
        const loads = plan.nodes.map((n) => n.expectedMs)
        logger.write(jobDef.id, stepId, 'system', `split across ${node.total} nodes: slowest ~${describeMs(Math.max(...loads))}, fastest ~${describeMs(Math.min(...loads))}`)
      }
      if (mine.files.length === 0) {
        logger.write(
          jobDef.id,
          stepId,
          'system',
          'this node got no files — a test command handed an empty list may run EVERYTHING; guard it with `[ -s "$IBRAHIM_TEST_FILES" ]`',
        )
      }
      if (impact) {
        const p = impact.plan
        if (p.basis.changedFiles === null) {
          logger.write(jobDef.id, stepId, 'system', `test impact: not ordered — ${impact.note ?? 'the changed files are not known'}`)
        } else if (!p.impacted.length) {
          logger.write(jobDef.id, stepId, 'system', `test impact: none of this node's files is linked to the ${p.basis.changedFiles} changed file(s) — order unchanged`)
        } else {
          logger.write(
            jobDef.id,
            stepId,
            'system',
            `test impact: ${p.impacted.length} of ${ordered.length} file(s) run first ($IBRAHIM_IMPACTED_TEST_FILES) — from ${p.basis.changedFiles} changed file(s), ${p.basis.historyRuns} earlier build(s)` +
              (p.basis.productionFiles !== null ? `, ${p.basis.productionFiles} file(s) seen in production traces` : ', no production traces'),
          )
          for (const f of p.impacted.slice(0, 5)) {
            logger.write(jobDef.id, stepId, 'system', `  ${f.path} — ${f.reasons.map(describeReason).join('; ')}${f.productionSpans ? ` · ${f.productionSpans} production spans/7d` : ''}`)
          }
        }
      }
      state.split = { node: node.index, total: node.total, files: mine.files.length, expectedMs: expected }
      state.impact = impact
        ? {
            changedFiles: impact.plan.basis.changedFiles,
            impacted: impact.plan.impacted.length,
            files: ordered.length,
            top: impact.plan.impacted.slice(0, 10).map((f) => ({ path: f.path, reasons: f.reasons.map(describeReason) })),
          }
        : undefined
      state.exitCode = 0
      return true
    }

    // PLAN_11 R2 §12/§42 — vulnerability, secret and dependency scanning. Runs
    // in its own container beside the job, never inside it.
    case 'scan': {
      const cfg = parseScanConfig(stepDef.with as Record<string, unknown> | undefined)
      logger.write(
        jobDef.id,
        stepId,
        'system',
        `${cfg.kind} scan with ${cfg.image}${cfg.failOn === 'none' ? ' (advisory)' : ` — fails at ${cfg.failOn} or worse`}`,
      )
      let result
      try {
        result = await runScan({
          cfg,
          jobContainer: container,
          imageRef: ctx.images.ref,
          labels: { 'ibrahim.pipeline-run': ctx.run.id, 'ibrahim.job': jobDef.id },
          onLog: (stream, line) => logger.write(jobDef.id, stepId, stream, line),
        })
      } catch (err) {
        // a scan that could not run is a failed step. Reporting it as clean
        // would be the single worst thing this step could do.
        logger.write(jobDef.id, stepId, 'stderr', (err as Error).message)
        state.exitCode = 1
        return false
      }

      logger.write(jobDef.id, stepId, 'stdout', `${result.target}: ${describeScan(result.summary)}`)
      for (const finding of result.summary.findings.slice(0, 25)) {
        const where = finding.package ? `${finding.package} ${finding.version ?? ''}`.trim() : finding.target
        const fix = finding.fixedVersion ? ` — fixed in ${finding.fixedVersion}` : ''
        logger.write(jobDef.id, stepId, 'stderr', `[${finding.severity}] ${finding.id} ${where}${fix}`)
      }
      if (result.summary.findings.length > 25) {
        logger.write(jobDef.id, stepId, 'system', `and ${result.summary.findings.length - 25} more — see the Security card`)
      }

      state.scan = {
        kind: cfg.kind,
        critical: result.summary.critical,
        high: result.summary.high,
        medium: result.summary.medium,
        low: result.summary.low,
        unknown: result.summary.unknown,
      }
      await recordScanRun({
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        runId: ctx.run.id,
        jobId: jobDef.id,
        stepName: stepId,
        cfg,
        result,
      }).catch((err) => logger.write(jobDef.id, stepId, 'system', `could not store scan results: ${(err as Error).message}`))

      // §12: the gate is enforced HERE, in the runner. A pipeline gated only in
      // the API is a pipeline that is gated in the UI and open in execution.
      const blocking = breaches(result.summary, cfg.failOn)
      if (blocking > 0) {
        logger.write(jobDef.id, stepId, 'stderr', `${blocking} finding(s) at ${cfg.failOn} or worse — failing the build`)
      }
      state.exitCode = blocking > 0 ? 1 : 0
      return blocking === 0
    }

    // PLAN_11 R6 §30 — copy this build's static assets into the retained store,
    // so the release that follows this one does not take them away from a
    // browser that is still running this one.
    case 'publish-static': {
      const cfg = parsePublishStaticConfig(stepDef.with as Record<string, unknown> | undefined)
      logger.write(jobDef.id, stepId, 'system', `publishing ${cfg.path} as /${cfg.urlPath} (keeping ${cfg.keep} releases)`)
      let result
      try {
        result = await publishStaticAssets(container, cfg, {
          projectId: ctx.project.id,
          runId: ctx.run.id,
          onLog: (line) => logger.write(jobDef.id, stepId, 'system', line),
        })
      } catch (err) {
        // a half-published bundle is worse than an unpublished one: the deploy
        // that follows would serve HTML referencing chunks that are not there
        logger.write(jobDef.id, stepId, 'stderr', `could not publish assets: ${(err as Error).message}`)
        state.exitCode = 1
        return false
      }
      logger.write(
        jobDef.id,
        stepId,
        'stdout',
        `${result.files} files (${Math.max(1, Math.round(result.bytes / 1024))} KB) → ${staticAssetBaseUrl(ctx.project.id)}/${result.urlPath}`,
      )
      if (result.pruned.length > 0) {
        logger.write(jobDef.id, stepId, 'system', `retention removed ${result.pruned.length} older asset bundle(s)`)
      }
      state.exitCode = 0
      return true
    }

    // PLAN_11 §19 — probe an environment that is already deployed. Host-side,
    // through the shared egress guard, so a pipeline cannot be pointed at the
    // platform's own network.
    case 'http-test': {
      const cfg = parseHttpTestConfig(stepDef.with as Record<string, unknown> | undefined)
      logger.write(jobDef.id, stepId, 'system', `testing ${cfg.baseUrl}`)
      const unhealthy = await waitForHealthy(ctx.project.workspaceId, cfg, (line) =>
        logger.write(jobDef.id, stepId, 'system', line),
      )
      if (unhealthy) {
        logger.write(jobDef.id, stepId, 'stderr', unhealthy)
        state.exitCode = 1
        return false
      }
      const { ok, results } = await runHttpChecks(ctx.project.workspaceId, cfg, (stream, line) =>
        logger.write(jobDef.id, stepId, stream, line),
      )
      state.checks = {
        total: results.length,
        passed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
      }
      state.exitCode = ok ? 0 : 1
      return ok
    }

    /**
     * K6_TESTING L3 — a saved performance test as a gate. Nothing about the
     * load is decided here: the step names a test, and the run goes through the
     * same door a person's does (caps, approved target, production
     * confirmation, concurrency). The generated traffic comes from the test's
     * load generator, never from this job's container.
     */
    case 'load-test': {
      const w = (stepDef.with ?? {}) as Record<string, unknown>
      const ref = typeof w.test === 'string' ? w.test.trim() : ''
      if (!ref) throw new Error('load-test: `with.test` is required — the name or id of a performance test')
      const test = await resolveTest(ctx.project.workspaceId, ref)
      const failOnRegression = w.failOnRegression === true
      // A step timeout only stops this step WAITING. Without this the load
      // would carry on behind a job that already reported red.
      const giveUpAt = stepDef.timeoutSeconds ? Date.now() + stepDef.timeoutSeconds * 1000 - 5_000 : null
      logger.write(jobDef.id, stepId, 'system', `running performance test "${test.name}"`)
      const run = await runAndWait({
        redis: redis(),
        test,
        userId: ctx.project.createdBy ?? null,
        trigger: 'pipeline',
        // production has to be said in the definition itself, where a reviewer reads it
        confirmProduction: w.confirmProduction === true,
        shouldStop: async () => (giveUpAt !== null && Date.now() > giveUpAt) || (await ctx.isCanceled()),
        onStatus: (status) => logger.write(jobDef.id, stepId, 'system', `run ${status}`),
      })
      const verdict = gateVerdict(run, { failOnRegression, baseline: failOnRegression ? await baselineSummary(test) : null })
      state.loadTest = runDigest(run)
      const digest = state.loadTest
      logger.write(
        jobDef.id,
        stepId,
        'stdout',
        `run #${run.number}: ${digest.requests ?? 0} requests, p95 ${digest.p95Ms == null ? '—' : `${Math.round(digest.p95Ms)}ms`}, ` +
          `${digest.errorRate == null ? '—' : `${(digest.errorRate * 100).toFixed(2)}%`} errors — /performance/runs/${run.id}`,
      )
      logger.write(jobDef.id, stepId, verdict.ok ? 'stdout' : 'stderr', verdict.reason)
      state.exitCode = verdict.ok ? 0 : 1
      return verdict.ok
    }

    /**
     * BURPSUITE Phase 7 — a security target as a gate. As with `load-test`,
     * nothing is decided here: the step names a target somebody approved and a
     * policy, and the run goes through the door a person's does. A gate that
     * sends requests says so in the definition (`confirmActive`), where a
     * reviewer of the pipeline reads it.
     */
    case 'security-gate': {
      const w = (stepDef.with ?? {}) as Record<string, unknown>
      const ref = typeof w.target === 'string' ? w.target.trim() : ''
      if (!ref) throw new Error('security-gate: `with.target` is required — the name or id of a security target')
      const target = await resolveSecurityTarget(ctx.project.workspaceId, ref)
      const policy = gatePolicySchema.parse({ mode: w.mode, failOn: w.failOn, newOnly: w.newOnly, failOnRegression: w.failOnRegression, failOnSpecRegression: w.failOnSpecRegression })
      logger.write(jobDef.id, stepId, 'system', `security gate on "${target.name}" (${policy.mode === 'safe_active' ? 'active' : 'passive'}, fails on ${policy.failOn})`)
      const started = await startGate({
        target,
        userId: ctx.project.createdBy ?? null,
        policy,
        trigger: 'pipeline',
        ref: ctx.branch ?? undefined,
        confirmActive: w.confirmActive === true,
        confirmProduction: w.confirmProduction === true,
      })
      // a step timeout only stops this step waiting; the run it started is bounded by its own limits
      const gate =
        (await waitForGate(started.id, {
          timeoutMs: stepDef.timeoutSeconds ? stepDef.timeoutSeconds * 1000 - 5_000 : 15 * 60_000,
          shouldStop: () => ctx.isCanceled(),
        })) ?? started
      const result = gate.result as GateResult | null
      state.securityGate = { gateId: gate.id, runId: gate.runId, status: gate.status, blocking: result?.blocking.length ?? 0, considered: result?.considered ?? 0 }
      const ok = gate.status === 'passed'
      for (const reason of result?.reasons ?? [`The gate was still ${gate.status} when this step stopped waiting.`]) logger.write(jobDef.id, stepId, ok ? 'stdout' : 'stderr', reason)
      for (const blocker of (result?.blocking ?? []).slice(0, 20)) {
        logger.write(jobDef.id, stepId, 'stderr', `  ${blocker.severity.padEnd(8)} ${blocker.method ?? ''} ${blocker.path ?? '(whole target)'} — ${blocker.title}${blocker.why === 'regression' ? ' [regression]' : ''}`)
      }
      logger.write(jobDef.id, stepId, 'stdout', `gate ${gate.status} — /security/gates?gate=${gate.id}`)
      state.exitCode = ok ? 0 : 1
      return ok
    }

    case 'deploy': {
      const rules = (ctx.project.branchRules as BranchRule[] | null) ?? []
      const environment = resolveDeployEnvironment(stepDef, rules, ctx.branch, ctx.target)
      if (environment === null) {
        logger.write(jobDef.id, stepId, 'system', `skipped: this run deploys to ${ctx.target!.environment} only`)
        state.exitCode = 0
        return true
      }
      // B6: with previews on, a PR build's deploy step must not ship the PR to a
      // real environment — `stepEnvironment` falls back to production
      if (ctx.run.trigger === 'pr' && (await previewsEnabled(ctx.project.id).catch(() => false))) {
        logger.write(jobDef.id, stepId, 'system', `skipped: a pull-request build deploys to its preview, not to ${environment}`)
        state.exitCode = 0
        return true
      }
      if (!deployHandler) {
        // plan 10 owns deployment — until it registers, the step records intent only
        logger.write(jobDef.id, stepId, 'system', `deploy → ${environment}: deployment manager not available (plan 10)`)
        state.exitCode = 0
        return true
      }
      // PLAN_11 §3: Build → Artifact → Release → Deployment. The release is
      // created here, mid-run, because a deploy step is exactly the moment the
      // chain needs one — the same row a later environment will re-deploy.
      const release = await ctx.ensureRelease()
      logger.write(
        jobDef.id,
        stepId,
        'system',
        release ? `deploy release #${release.number} (${release.version}) → ${environment}` : `deploy → ${environment}`,
      )
      await deployHandler({
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        runId: ctx.run.id,
        environment,
        branch: ctx.branch,
        sha: ctx.ref,
        releaseId: release?.id ?? null,
        imageRef: release?.imageRef ?? ctx.images.ref,
      })
      ctx.deployedEnvironments.add(environment)
      state.exitCode = 0
      return true
    }
  }

  // shell steps (raw `run` + shell-backed built-ins) exec inside the job container
  const script = builtinScript(stepDef)
  const exec = await container.exec({
    Cmd: ['/bin/sh', '-c', stepDef.timeoutSeconds ? withStepWatchdog(script, stepDef.timeoutSeconds) : script],
    Env: Object.entries(stepDef.env ?? {}).map(([k, v]) => `${k}=${v}`),
    WorkingDir: '/workspace',
    AttachStdout: true,
    AttachStderr: true,
  })
  const stream = await exec.start({})
  const stdout = lineSink((line) => logger.write(jobDef.id, stepId, 'stdout', line))
  const stderr = lineSink((line) => logger.write(jobDef.id, stepId, 'stderr', line))
  docker().modem.demuxStream(stream, stdout, stderr)
  await new Promise<void>((resolve) => {
    stream.on('end', resolve)
    stream.on('close', resolve)
    stream.on('error', resolve)
  })
  stdout.end()
  stderr.end()
  const { ExitCode } = await exec.inspect()
  state.exitCode = ExitCode ?? -1
  if (ExitCode !== 0) logger.write(jobDef.id, stepId, 'system', `exit code ${ExitCode}`)
  return ExitCode === 0
}

// ---- persistence helpers -----------------------------------------------------------

async function patchRun(runId: string, patch: Partial<typeof pipelineRuns.$inferInsert>): Promise<void> {
  await db.update(pipelineRuns).set(patch).where(eq(pipelineRuns.id, runId))
}

/** Archive the finished run (jobs + scrubbed logs) to the run archive (§12.3). */
async function archiveRun(
  project: ProjectRow,
  run: PipelineRunRow,
  status: string,
  jobs: JobState[],
  lines: PipelineLogLine[],
  durationMs: number,
): Promise<string | null> {
  try {
    return await runArchive.put('pipeline', {
      '@timestamp': nowIso(),
      workspaceId: project.workspaceId,
      kind: 'pipeline.run',
      resourceType: 'project',
      resourceId: project.id,
      runId: run.id,
      number: run.number,
      projectName: project.name,
      status,
      durationMs,
      jobs,
      logs: lines,
    })
  } catch (err) {
    log.warn({ err: (err as Error).message, runId: run.id }, 'run archive drop: es unreachable')
    return null
  }
}
