import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import type { appEnvironments } from '../../db/schema/applications.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { rumPages, rumStoreAvailable } from '../../telemetry-store/index.js'
import { expandLibraryRefs } from '../pipelines/library.js'
import { normalizePipelineDef, type PipelineDef, type PipelineJob } from '../pipelines/schemas.js'
import { loadProject } from '../pipelines/service.js'
import { listDomains } from './domains.js'
import { definitionHash } from './pipeline-source.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow } from './service.js'

/**
 * Release readiness setup, phase 2 — "Set up" on the overview's Load test row.
 *
 * This module PROPOSES; it does not create. The wizard takes the proposal, lets the
 * reader change it, and creates and runs the test through the shipped
 * `POST /performance/tests` + `/run` — so the target-approval rule, the per-environment
 * caps, the production confirmation and the audit all stay where they live.
 *
 * What is proposed, and from where:
 *   - the target: an environment's ACTIVE domain, which is a verified domain and so an
 *     approved load-test target with nobody asked; a non-production one is preferred;
 *   - the requests: the pages real users opened most (RUM, last 7 days) — only concrete
 *     paths, because `/orders/:id` is a template, not something a test can request —
 *     then the app's health path, then `/`;
 *   - the load: gentle — 10 users for about two minutes — with p95 and error-rate
 *     thresholds a reader can read.
 *
 * And one optional pipeline change: "run it after every staging deploy" adds a
 * `load-test` step after the environment's `deploy` step, written through the same
 * normalizer + version check as every other pipeline save.
 */

type EnvRow = typeof appEnvironments.$inferSelect

export interface LoadTestSetupEnvironment {
  id: string
  name: string
  slot: 'dev' | 'staging' | 'production'
  /** https URL of an active domain; null = nothing to point a test at yet */
  url: string | null
  /** the load-test environment this maps to — production needs a typed confirmation to run */
  testEnvironment: 'development' | 'staging' | 'production'
  /** a `deploy` step for this slot exists in a pipeline Ibrahim manages */
  canGate: boolean
}

export interface LoadTestSetupPath {
  path: string
  label: string
  source: 'rum' | 'health' | 'home'
  views: number | null
}

export interface LoadTestSetup {
  environments: LoadTestSetupEnvironment[]
  /** the environment to start on: a non-production one with a URL, else production with one, else null */
  suggestedEnvironmentId: string | null
  paths: LoadTestSetupPath[]
  /** RUM could be read (false = no store, or it failed — the paths are only the fallbacks) */
  rumUsed: boolean
  defaults: { users: number; rampSeconds: number; holdSeconds: number; p95Ms: number; errorRatePct: number }
  /** load tests that already watch this app */
  existing: { id: string; name: string; environment: string | null; lastRunAt: string | null }[]
  suggestedName: string
  /** version token for the optional pipeline gate */
  pipelineHash: string
}

const TEST_ENV: Record<EnvRow['slot'], LoadTestSetupEnvironment['testEnvironment']> = {
  dev: 'development',
  staging: 'staging',
  production: 'production',
}

/** `/orders/:id`, `/u/[name]`, `{id}` — a template, not a request */
const isConcretePath = (p: string) => p.startsWith('/') && !/[:[\]{}*]/.test(p) && p.length <= 300

const deploysTo = (job: PipelineJob, slot: string) => job.steps.some((s) => s.uses === 'deploy' && (s.with?.environment ?? 'production') === slot)

async function visualPipeline(app: ApplicationRow) {
  if (!app.projectId) return null
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as Record<string, unknown> & { type?: string; definition?: unknown }
  if (stored.type !== 'visual') return { project, stored, def: null as PipelineDef | null }
  try {
    return { project, stored, def: normalizePipelineDef(stored.definition) }
  } catch {
    return { project, stored, def: null }
  }
}

export async function loadTestSetup(app: ApplicationRow, envs: EnvRow[]): Promise<LoadTestSetup> {
  const cfg = (app.config ?? {}) as AppConfig
  const detected = (app.detected ?? {}) as AppDetected
  const [domains, pipeline] = await Promise.all([listDomains(app).catch(() => []), visualPipeline(app).catch(() => null)])

  const environments: LoadTestSetupEnvironment[] = envs.map((e) => {
    const d = domains.find((x) => x.environmentId === e.id && x.status === 'active')
    return {
      id: e.id,
      name: e.name,
      slot: e.slot,
      url: d ? `https://${d.domain}${d.pathPrefix}` : null,
      testEnvironment: TEST_ENV[e.slot],
      canGate: !!pipeline?.def && e.slot !== 'production' && pipeline.def.jobs.some((j) => deploysTo(j, e.slot)),
    }
  })
  const withUrl = environments.filter((e) => e.url)
  const suggested = withUrl.find((e) => e.slot === 'staging') ?? withUrl.find((e) => e.slot !== 'production') ?? withUrl[0] ?? null

  // the pages real users open most — concrete ones only
  const paths: LoadTestSetupPath[] = []
  let rumUsed = false
  if (rumStoreAvailable()) {
    const now = Date.now()
    const pages = await rumPages({ workspaceId: app.workspaceId, appId: app.id, fromMs: now - 7 * 86_400_000, toMs: now }, 25).catch(() => null)
    if (pages) {
      rumUsed = true
      for (const p of pages.items) {
        if (!isConcretePath(p.path) || paths.some((x) => x.path === p.path)) continue
        paths.push({ path: p.path, label: p.path === '/' ? 'Home page' : p.path, source: 'rum', views: p.views })
        if (paths.length >= 5) break
      }
    }
  }
  const health = cfg.healthPath ?? detected.healthPath ?? null
  if (health && isConcretePath(health) && !paths.some((p) => p.path === health)) {
    paths.push({ path: health, label: 'Health check', source: 'health', views: null })
  }
  if (!paths.some((p) => p.path === '/') && (detected.kind ?? 'web') !== 'api') {
    paths.push({ path: '/', label: 'Home page', source: 'home', views: null })
  }

  const watching = await db
    .select({ id: loadTests.id, name: loadTests.name, environment: sql<string | null>`${loadTests.definition} ->> 'environment'` })
    .from(loadTests)
    .where(and(eq(loadTests.workspaceId, app.workspaceId), sql`${loadTests.definition} -> 'watch' ->> 'appId' = ${app.id}`))
    .orderBy(loadTests.name)
    .limit(20)
  const existing = await Promise.all(
    watching.map(async (t) => {
      const [run] = await db
        .select({ at: loadTestRuns.createdAt })
        .from(loadTestRuns)
        .where(and(eq(loadTestRuns.workspaceId, app.workspaceId), eq(loadTestRuns.testId, t.id)))
        .orderBy(desc(loadTestRuns.createdAt))
        .limit(1)
      return { ...t, lastRunAt: run?.at ?? null }
    }),
  )

  return {
    environments,
    suggestedEnvironmentId: suggested?.id ?? null,
    paths: paths.length ? paths : [{ path: '/', label: 'Home page', source: 'home', views: null }],
    rumUsed,
    defaults: { users: 10, rampSeconds: 30, holdSeconds: 90, p95Ms: 1000, errorRatePct: 1 },
    existing,
    suggestedName: `${app.name} — everyday traffic`.slice(0, 120),
    pipelineHash: definitionHash(pipeline?.stored.type === 'visual' ? pipeline.stored.definition : null),
  }
}

/** `deploy` to `slot`, then `load-test` — idempotent: a gate already naming this test is left alone. */
export function addLoadTestGate(def: PipelineDef, slot: string, test: { id: string; name: string }): PipelineDef | 'already' | 'no_deploy' {
  const jobs = structuredClone(def.jobs)
  const job = jobs.find((j) => deploysTo(j, slot))
  if (!job) return 'no_deploy'
  if (jobs.some((j) => j.steps.some((s) => s.uses === 'load-test' && (s.with?.test === test.id || s.with?.test === test.name)))) return 'already'
  const at = job.steps.findIndex((s) => s.uses === 'deploy' && (s.with?.environment ?? 'production') === slot)
  job.steps.splice(at + 1, 0, {
    uses: 'load-test',
    name: `Load test ${slot}`,
    always: false,
    continueOnError: false,
    // by id: a rename must not quietly break the gate
    with: { test: test.id },
  })
  return { ...def, jobs }
}

/** "Run it after every staging deploy" — written like every other pipeline save, with the version check. */
export async function applyLoadTestGate(
  app: ApplicationRow,
  env: EnvRow,
  body: { testId: string; hash: string },
): Promise<{ status: 'updated' | 'already'; hash: string }> {
  if (env.slot === 'production') {
    throw errors.badRequest('gate_not_production', 'A load test runs after a deploy to a test environment — not after production, where it would load real users.')
  }
  const [test] = await db
    .select({ id: loadTests.id, name: loadTests.name })
    .from(loadTests)
    .where(and(eq(loadTests.workspaceId, app.workspaceId), eq(loadTests.id, body.testId)))
    .limit(1)
  if (!test) throw errors.notFound('Load test', body.testId)
  const pipeline = await visualPipeline(app)
  if (!pipeline?.def) {
    throw errors.conflict('yaml_pipeline', 'This pipeline is a file in the repository — add a `load-test` step after the deploy there.')
  }
  const hash = definitionHash(pipeline.stored.definition)
  if (hash !== body.hash) throw errors.conflict('pipeline_changed', 'The pipeline was changed since this was shown — review it again')
  const next = addLoadTestGate(pipeline.def, env.slot, test)
  if (next === 'already') return { status: 'already', hash }
  if (next === 'no_deploy') throw errors.conflict('no_deploy_step', `No step in the pipeline deploys to ${env.name}.`)
  const normalized = normalizePipelineDef(next)
  await expandLibraryRefs(app.workspaceId, normalized)
  await db
    .update(projects)
    .set({ pipelineSource: { ...pipeline.stored, type: 'visual', definition: normalized } })
    .where(and(eq(projects.id, pipeline.project.id), eq(projects.workspaceId, app.workspaceId)))
  return { status: 'updated', hash: definitionHash(normalized) }
}
