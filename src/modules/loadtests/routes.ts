import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, ilike, inArray, lt, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { loadTestRunners, loadTestRuns, loadTestTargets, loadTests } from '../../db/schema/loadtests.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { getMemberRole } from '../../plugins/auth.js'
import { loadUpload } from '../datasets/uploads.js'
import { docker as platformDocker } from '../pipelines/dockerhost.js'
import { k6Engine } from './k6.js'
import { loadCluster } from '../k8s/service.js'
import { probeK8sRunner } from './hosts.js'
import { PLATFORM_RUNNER_LABEL, loadRunner, probeDocker, runnerClient, serializeRunner } from './runners.js'
import { listApprovedTargets, normalizeApprovedHost, targetStatus } from './targets.js'
import {
  approveTargetSchema,
  baselineSchema,
  createRunnerSchema,
  createTestSchema,
  definitionSchema,
  limitsFor,
  patchRunnerSchema,
  patchTestSchema,
  runTestSchema,
  type TestMode,
} from './schemas.js'
import {
  ACTIVE_STATUSES,
  assertGenerators,
  baselineFor,
  definitionOf,
  isActive,
  isUniqueViolation,
  loadRun,
  loadTest,
  loadTestCancelKey,
  loadTestChannel,
  serializeRun,
  serializeRunBrief,
  serializeTest,
  startRun,
  validateTest,
} from './service.js'

/**
 * K6_TESTING L0 — performance tests, their runs, and the Docker hosts that
 * generate the load.
 *
 * Reads Viewer+, writes Editor+, and it rides the pipeline scopes rather than
 * minting its own: a load test is something a CI token runs, and a new scope
 * would lock every token already issued out of it. Runners are Admin — a runner
 * is a credential to a Docker daemon, and adding one widens what the SERVER
 * connects to.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const listTestsQuery = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const listRunsQuery = z.object({
  testId: z.string().uuid().optional(),
  status: z.enum(['active', 'completed', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const FAILED_STATUSES = ['failed', 'threshold_failed', 'timeout', 'cancelled']

async function writeSecrets(
  workspaceId: string,
  ownerType: 'load_test' | 'load_test_runner',
  ownerId: string,
  values: Record<string, string | null | undefined> | undefined,
): Promise<void> {
  for (const [key, value] of Object.entries(values ?? {})) {
    if (value === undefined) continue
    if (value === null || value === '') await vault.remove(ownerType, ownerId, key)
    else await vault.put(workspaceId, ownerType, ownerId, key, value)
  }
}

export async function loadTestRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]
  const run: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('run:pipelines')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:pipelines')]

  // live status · points · log lines — any workspace member may subscribe
  app.realtime.registerAuthorizer('loadtest-run', async (channel, ctx) => {
    const runId = channel.slice('loadtest-run:'.length)
    if (!UUID_RE.test(runId)) return false
    const [row] = await db
      .select({ workspaceId: loadTestRuns.workspaceId })
      .from(loadTestRuns)
      .where(eq(loadTestRuns.id, runId))
      .limit(1)
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- limits ------------------------------------------------------------------------

  /** What a run may ask for, per environment — read before the editor offers a number. */
  app.get('/performance/limits', { preHandler: read }, async () => ({
    engine: k6Engine.id,
    engineImage: k6Engine.image(),
    /** L5: the image a test that drives a browser runs in */
    browserImage: k6Engine.image(true),
    maxConcurrentRuns: config.LOADTEST_MAX_CONCURRENT_RUNS,
    /** L4: how many load generators one run may be spread across */
    maxGenerators: config.LOADTEST_MAX_GENERATORS,
    /** L4: a script may only reach the hosts its test declares */
    scriptHostAllowlist: config.LOADTEST_SCRIPT_HOST_ALLOWLIST,
    default: limitsFor('staging'),
    production: limitsFor('production'),
    platformRunnerLabel: PLATFORM_RUNNER_LABEL,
  }))

  // ---- tests -------------------------------------------------------------------------

  app.get('/performance/tests', { preHandler: read }, async (req) => {
    const query = listTestsQuery.parse(req.query)
    const conds = [eq(loadTests.workspaceId, req.workspaceId!)]
    if (query.q) conds.push(ilike(loadTests.name, `%${query.q}%`))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(loadTests.createdAt, c.createdAt), and(eq(loadTests.createdAt, c.createdAt), lt(loadTests.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(loadTests)
      .where(and(...conds))
      .orderBy(desc(loadTests.createdAt), desc(loadTests.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)

    // the latest run per test, so the list can say how each one last went
    const ids = page.items.map((t) => t.id)
    const latest = new Map<string, ReturnType<typeof serializeRunBrief>>()
    if (ids.length > 0) {
      const runs = await db
        .selectDistinctOn([loadTestRuns.testId])
        .from(loadTestRuns)
        .where(and(eq(loadTestRuns.workspaceId, req.workspaceId!), inArray(loadTestRuns.testId, ids)))
        .orderBy(loadTestRuns.testId, desc(loadTestRuns.number))
      for (const r of runs) latest.set(r.testId, serializeRunBrief(r))
    }
    return {
      items: await Promise.all(page.items.map(async (t) => ({ ...(await serializeTest(t)), lastRun: latest.get(t.id) ?? null }))),
      nextCursor: page.nextCursor,
    }
  })

  app.post('/performance/tests', { preHandler: write }, async (req, reply) => {
    const body = createTestSchema.parse(req.body)
    if (body.runnerId) await loadRunner(req.workspaceId!, body.runnerId)
    await assertGenerators(req.workspaceId!, body.generators ?? [])
    // a data file is named by id, so the id is checked against THIS workspace
    if (body.definition.data) await loadUpload(req.workspaceId!, body.definition.data.uploadRef)
    try {
      const [row] = await db
        .insert(loadTests)
        .values({
          workspaceId: req.workspaceId!,
          name: body.name,
          description: body.description,
          mode: body.mode,
          definition: body.definition,
          script: body.script,
          runnerId: body.runnerId ?? null,
          generators: body.generators ?? [],
          createdBy: req.auth!.userId,
          updatedBy: req.auth!.userId,
        })
        .returning()
      if (!row) throw errors.internal('performance test insert failed')
      await writeSecrets(req.workspaceId!, 'load_test', row.id, body.secrets)
      await audit(req, 'load_test.create', 'load_test', row.id, { name: row.name })
      return reply.status(201).send(await serializeTest(row))
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.conflict('test_name_taken', `A test named "${body.name}" already exists`)
      throw e
    }
  })

  app.get('/performance/tests/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeTest(await loadTest(req.workspaceId!, id))
  })

  app.patch('/performance/tests/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchTestSchema.parse(req.body)
    const existing = await loadTest(req.workspaceId!, id)
    if (body.runnerId) await loadRunner(req.workspaceId!, body.runnerId)
    if (body.generators) await assertGenerators(req.workspaceId!, body.generators)
    if (body.definition?.data) await loadUpload(req.workspaceId!, body.definition.data.uploadRef)

    const { secrets, ...fields } = body
    // the version names what would EXECUTE: a rename is not a new version
    const executes =
      (fields.mode !== undefined && fields.mode !== existing.mode) ||
      (fields.script !== undefined && fields.script !== existing.script) ||
      (fields.definition !== undefined && JSON.stringify(fields.definition) !== JSON.stringify(definitionOf(existing)))
    try {
      const [row] = await db
        .update(loadTests)
        .set({ ...fields, updatedBy: req.auth!.userId, ...(executes ? { version: existing.version + 1 } : {}) })
        .where(and(eq(loadTests.id, id), eq(loadTests.workspaceId, req.workspaceId!)))
        .returning()
      await writeSecrets(req.workspaceId!, 'load_test', id, secrets)
      return serializeTest(row ?? existing)
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.conflict('test_name_taken', `A test named "${body.name}" already exists`)
      throw e
    }
  })

  app.delete('/performance/tests/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const test = await loadTest(req.workspaceId!, id)
    const [active] = await db
      .select({ id: loadTestRuns.id })
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, id), inArray(loadTestRuns.status, [...ACTIVE_STATUSES])))
      .limit(1)
    if (active) throw errors.conflict('test_running', 'This test is running. Cancel the run before deleting the test.')
    await db.delete(loadTestRuns).where(and(eq(loadTestRuns.testId, id), eq(loadTestRuns.workspaceId, req.workspaceId!)))
    await db.delete(loadTests).where(and(eq(loadTests.id, id), eq(loadTests.workspaceId, req.workspaceId!)))
    await vault.removeAll('load_test', id)
    await audit(req, 'load_test.delete', 'load_test', id, { name: test.name })
    return reply.status(204).send()
  })

  /**
   * Validate without saving and without a Docker host: the body may carry the
   * editor's unsaved state, so "is this runnable" is answered before Save.
   */
  app.post('/performance/tests/:id/validate', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const test = await loadTest(req.workspaceId!, id)
    const body = z
      .object({ mode: z.enum(['builder', 'script']).optional(), definition: definitionSchema.optional(), script: z.string().max(400_000).optional() })
      .parse(req.body ?? {})
    return validateTest((body.mode ?? test.mode) as TestMode, body.definition ?? definitionOf(test), body.script ?? test.script)
  })

  /**
   * L2 — choose the run later runs are compared against, or clear it. Only a
   * run that finished with a result can be one: comparing against a cancelled
   * run would be comparing against nothing.
   */
  app.put('/performance/tests/:id/baseline', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const { runId } = baselineSchema.parse(req.body)
    const test = await loadTest(req.workspaceId!, id)
    if (runId) {
      const candidate = await loadRun(req.workspaceId!, runId)
      if (candidate.testId !== test.id) throw errors.badRequest('baseline_other_test', 'That run belongs to another test')
      if (!candidate.summary) throw errors.badRequest('baseline_no_result', 'That run has no result to compare against')
    }
    const [row] = await db
      .update(loadTests)
      .set({ baselineRunId: runId, updatedBy: req.auth!.userId })
      .where(and(eq(loadTests.id, id), eq(loadTests.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'load_test.baseline', 'load_test', id, { runId })
    return serializeTest(row ?? test)
  })

  app.post('/performance/tests/:id/run', { preHandler: run }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = runTestSchema.parse(req.body ?? {})
    const test = await loadTest(req.workspaceId!, id)
    const row = await startRun({
      test,
      userId: req.auth!.userId,
      runnerId: body.runnerId,
      generators: body.generators,
      confirmProduction: body.confirmProduction,
    })
    await audit(req, 'load_test.run', 'load_test_run', row.id, {
      testId: test.id,
      name: test.name,
      environment: definitionOf(test).environment,
      target: definitionOf(test).target.baseUrl,
      runner: row.runnerLabel,
    })
    return reply.status(202).send(serializeRun(row))
  })

  // ---- targets (L3) -----------------------------------------------------------------

  /** Whether a base URL may be loaded, and on what basis — asked by the editor as the target is typed. */
  app.get('/performance/targets/check', { preHandler: read }, async (req) => {
    const { baseUrl } = z.object({ baseUrl: z.string().max(2000).default('') }).parse(req.query)
    return targetStatus(req.workspaceId!, baseUrl)
  })

  app.get('/performance/targets', { preHandler: read }, async (req) => ({
    required: config.LOADTEST_REQUIRE_APPROVED_TARGET,
    items: await listApprovedTargets(req.workspaceId!),
  }))

  /**
   * Admin, and audited: approving a host is the workspace saying "we may put
   * load on this machine", which is a claim about somebody's infrastructure and
   * should have a name beside it.
   */
  app.post('/performance/targets', { preHandler: admin }, async (req, reply) => {
    const body = approveTargetSchema.parse(req.body)
    const host = normalizeApprovedHost(body.host)
    if (!host) throw errors.badRequest('invalid_host', 'Enter one hostname or IP address — no wildcard, port or path')
    try {
      const [row] = await db
        .insert(loadTestTargets)
        .values({ workspaceId: req.workspaceId!, host, note: body.note, createdBy: req.auth!.userId })
        .returning()
      if (!row) throw errors.internal('target insert failed')
      await audit(req, 'load_test_target.approve', 'load_test_target', row.id, { host })
      return reply.status(201).send(row)
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.conflict('target_exists', `${host} is already approved`)
      throw e
    }
  })

  app.delete('/performance/targets/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .delete(loadTestTargets)
      .where(and(eq(loadTestTargets.id, id), eq(loadTestTargets.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('load test target', id)
    await audit(req, 'load_test_target.revoke', 'load_test_target', id, { host: row.host })
    return reply.status(204).send()
  })

  // ---- runs --------------------------------------------------------------------------

  app.get('/performance/runs', { preHandler: read }, async (req) => {
    const query = listRunsQuery.parse(req.query)
    const conds = [eq(loadTestRuns.workspaceId, req.workspaceId!)]
    if (query.testId) conds.push(eq(loadTestRuns.testId, query.testId))
    if (query.status === 'active') conds.push(inArray(loadTestRuns.status, [...ACTIVE_STATUSES]))
    if (query.status === 'completed') conds.push(eq(loadTestRuns.status, 'completed'))
    if (query.status === 'failed') conds.push(inArray(loadTestRuns.status, FAILED_STATUSES))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(loadTestRuns.createdAt, c.createdAt), and(eq(loadTestRuns.createdAt, c.createdAt), lt(loadTestRuns.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(loadTestRuns)
      .where(and(...conds))
      .orderBy(desc(loadTestRuns.createdAt), desc(loadTestRuns.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeRunBrief), nextCursor: page.nextCursor }
  })

  app.get('/performance/runs/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadRun(req.workspaceId!, id)
    const [test] = await db
      .select({ baselineRunId: loadTests.baselineRunId })
      .from(loadTests)
      .where(and(eq(loadTests.id, row.testId), eq(loadTests.workspaceId, req.workspaceId!)))
      .limit(1)
    return { ...serializeRun(row), isBaseline: test?.baselineRunId === row.id, baseline: await baselineFor(row) }
  })

  const cancelRun = async (row: Awaited<ReturnType<typeof loadRun>>): Promise<void> => {
    // the flag first: a worker that picks the job up between these two writes sees it
    await app.redis.set(loadTestCancelKey(row.id), '1', 'EX', 3600)
    if (row.status === 'queued') {
      const [updated] = await db
        .update(loadTestRuns)
        .set({ status: 'cancelled', finishedAt: new Date().toISOString() })
        .where(and(eq(loadTestRuns.id, row.id), eq(loadTestRuns.status, 'queued')))
        .returning({ id: loadTestRuns.id })
      if (updated) await app.realtime.publish(loadTestChannel(row.id), { status: 'cancelled', error: null }, 'status')
    }
  }

  app.post('/performance/runs/:id/cancel', { preHandler: run }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadRun(req.workspaceId!, id)
    if (!isActive(row.status)) throw errors.conflict('run_not_active', `This run already ended (${row.status})`)
    await cancelRun(row)
    await audit(req, 'load_test.cancel', 'load_test_run', id)
    return serializeRun(await loadRun(req.workspaceId!, id))
  })

  /** The kill switch: stop every run this workspace has in flight. */
  app.post('/performance/runs/cancel-all', { preHandler: run }, async (req) => {
    const rows = await db
      .select()
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.workspaceId, req.workspaceId!), inArray(loadTestRuns.status, [...ACTIVE_STATUSES])))
    for (const row of rows) await cancelRun(row)
    if (rows.length > 0) await audit(req, 'load_test.cancel_all', 'load_test_run', rows[0]!.id, { count: rows.length })
    return { cancelled: rows.length }
  })

  // ---- runners -----------------------------------------------------------------------

  const runnerWithKeys = async (row: Awaited<ReturnType<typeof loadRunner>>) =>
    serializeRunner(row, (await vault.listKeys('load_test_runner', row.id)).map((k) => k.key))

  app.get('/performance/runners', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(loadTestRunners)
      .where(eq(loadTestRunners.workspaceId, req.workspaceId!))
      .orderBy(loadTestRunners.name)
    return { items: await Promise.all(rows.map(runnerWithKeys)), platform: { label: PLATFORM_RUNNER_LABEL } }
  })

  /** Is the platform's own Docker host there? Asked on demand — a list must not wait on a daemon. */
  app.post('/performance/runners/platform/test', { preHandler: write }, async () => {
    try {
      return { ok: true, info: await probeDocker(platformDocker()), error: null }
    } catch (err) {
      return { ok: false, info: null, error: (err as Error).message }
    }
  })

  const clearDefault = async (workspaceId: string, exceptId?: string): Promise<void> => {
    const conds = [eq(loadTestRunners.workspaceId, workspaceId), eq(loadTestRunners.isDefault, true)]
    if (exceptId) conds.push(ne(loadTestRunners.id, exceptId))
    await db.update(loadTestRunners).set({ isDefault: false }).where(and(...conds))
  }

  /** A client certificate is three files or none; half of one would silently connect in plaintext. */
  const assertWholeTls = (keys: Set<string>): void => {
    const present = ['ca', 'cert', 'key'].filter((k) => keys.has(k))
    if (present.length > 0 && present.length < 3) {
      throw errors.badRequest('partial_tls', 'A TLS connection needs all three: the CA certificate, the client certificate and the client key')
    }
  }

  app.post('/performance/runners', { preHandler: admin }, async (req, reply) => {
    const body = createRunnerSchema.parse(req.body)
    const provided = new Set(Object.entries(body.secrets ?? {}).filter(([, v]) => v).map(([k]) => k))
    if (body.kind === 'ssh' && !provided.has('sshKey')) {
      throw errors.badRequest('ssh_key_required', 'An ssh runner needs a private key')
    }
    if (body.kind === 'tcp') assertWholeTls(provided)
    if (body.kind === 'k8s') {
      if (!body.clusterId || !body.namespace) {
        throw errors.badRequest('cluster_required', 'A Kubernetes runner needs a cluster and a namespace')
      }
      // the registry row, under THIS workspace — a runner never names a cluster by address
      await loadCluster(req.workspaceId!, body.clusterId)
    } else if (!body.host) {
      throw errors.badRequest('host_required', 'Enter the Docker host this runner connects to')
    }
    const tls = provided.has('cert')
    const port = body.kind === 'k8s' ? 0 : (body.port ?? (body.kind === 'ssh' ? 22 : tls ? 2376 : 2375))
    if (body.isDefault) await clearDefault(req.workspaceId!)
    try {
      const [row] = await db
        .insert(loadTestRunners)
        .values({
          workspaceId: req.workspaceId!,
          name: body.name,
          kind: body.kind,
          host: body.kind === 'k8s' ? '' : body.host!,
          port,
          clusterId: body.kind === 'k8s' ? body.clusterId! : null,
          namespace: body.kind === 'k8s' ? body.namespace! : null,
          username: body.kind === 'ssh' ? body.username || 'root' : null,
          isDefault: body.isDefault ?? false,
          createdBy: req.auth!.userId,
        })
        .returning()
      if (!row) throw errors.internal('runner insert failed')
      await writeSecrets(req.workspaceId!, 'load_test_runner', row.id, body.secrets)
      await audit(req, 'load_test_runner.create', 'load_test_runner', row.id, {
        name: row.name,
        host: row.host,
        kind: row.kind,
        ...(row.kind === 'k8s' ? { clusterId: row.clusterId, namespace: row.namespace } : {}),
      })
      return reply.status(201).send(await runnerWithKeys(row))
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.conflict('runner_name_taken', `A runner named "${body.name}" already exists`)
      throw e
    }
  })

  app.patch('/performance/runners/:id', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchRunnerSchema.parse(req.body)
    const existing = await loadRunner(req.workspaceId!, id)
    const { secrets, ...fields } = body
    if (existing.kind === 'tcp' && secrets) {
      const stored = new Set((await vault.listKeys('load_test_runner', id)).map((k) => k.key))
      for (const [key, value] of Object.entries(secrets)) {
        if (value) stored.add(key)
        else if (value === '') stored.delete(key)
      }
      assertWholeTls(stored)
    }
    if (fields.isDefault) await clearDefault(req.workspaceId!, id)
    // the kind is what the credential is FOR; changing it would orphan the stored one
    delete fields.kind
    if (existing.kind === 'k8s') {
      delete fields.host
      delete fields.port
      if (fields.clusterId) await loadCluster(req.workspaceId!, fields.clusterId)
    } else {
      delete fields.clusterId
      delete fields.namespace
    }
    try {
      const [row] = await db
        .update(loadTestRunners)
        // the address changed: what the last Test said no longer describes this row
        .set({
          ...fields,
          ...(fields.host || fields.port || fields.clusterId || fields.namespace ? { lastStatus: null, lastError: null, info: null } : {}),
        })
        .where(and(eq(loadTestRunners.id, id), eq(loadTestRunners.workspaceId, req.workspaceId!)))
        .returning()
      await writeSecrets(req.workspaceId!, 'load_test_runner', id, secrets)
      await audit(req, 'load_test_runner.update', 'load_test_runner', id, { name: existing.name })
      return runnerWithKeys(row ?? existing)
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.conflict('runner_name_taken', `A runner named "${body.name}" already exists`)
      throw e
    }
  })

  app.delete('/performance/runners/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const runner = await loadRunner(req.workspaceId!, id)
    const users = await db
      .select({ name: loadTests.name })
      .from(loadTests)
      .where(
        and(
          eq(loadTests.workspaceId, req.workspaceId!),
          // chosen as the runner, or as one of several generators
          or(eq(loadTests.runnerId, id), sql`${loadTests.generators} @> ${JSON.stringify([{ runnerId: id }])}::jsonb`),
        ),
      )
      .limit(5)
    if (users.length > 0) {
      throw errors.conflict('runner_in_use', `Still chosen by: ${users.map((u) => u.name).join(', ')}. Pick another runner for those tests first.`, {
        tests: users.map((u) => u.name),
      })
    }
    await db.delete(loadTestRunners).where(and(eq(loadTestRunners.id, id), eq(loadTestRunners.workspaceId, req.workspaceId!)))
    await vault.removeAll('load_test_runner', id)
    await audit(req, 'load_test_runner.delete', 'load_test_runner', id, { name: runner.name })
    return reply.status(204).send()
  })

  /** Connect and ask the daemon who it is. The answer is stored, so the list shows it without reconnecting. */
  app.post('/performance/runners/:id/test', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    const runner = await loadRunner(req.workspaceId!, id)
    let patch: Partial<typeof loadTestRunners.$inferInsert>
    try {
      if (runner.kind === 'k8s') {
        const cluster = await loadCluster(req.workspaceId!, runner.clusterId ?? '')
        const probe = await probeK8sRunner(cluster, runner.namespace ?? '')
        const info = { version: probe.version, os: 'Kubernetes', cpus: 0, memoryBytes: 0, name: cluster.name }
        patch =
          probe.missing.length > 0
            ? {
                lastStatus: 'error',
                info,
                lastError: `Connected, but the cluster credential may not ${probe.missing.join(', ')} in ${runner.namespace}. A run would fail.`,
              }
            : { lastStatus: 'ok', lastError: null, info }
      } else {
        const info = await probeDocker(await runnerClient(runner))
        patch = { lastStatus: 'ok', lastError: null, info }
      }
    } catch (err) {
      patch = { lastStatus: 'error', lastError: (err as Error).message.slice(0, 500) }
    }
    const [row] = await db
      .update(loadTestRunners)
      .set({ ...patch, lastCheckedAt: new Date().toISOString() })
      .where(eq(loadTestRunners.id, id))
      .returning()
    return runnerWithKeys(row ?? runner)
  })
}
