import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, asc, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { workflowRuns } from '../src/db/schema/workflows.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { tickBackfill } from '../src/modules/workflows/backfills.js'
import { fromYaml, toYaml, unifiedDiff } from '../src/modules/workflows/dsl.js'
import { importAirflow, importPrefect } from '../src/modules/workflows/importers.js'
import { enumerateIntervals, intervalFor } from '../src/modules/workflows/intervals.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * WORKFLOW_DAG W6 + W7 acceptance tests.
 *
 * The plan's two "done when" statements are what these check:
 *   W6 — "re-running last month is a date range, not a script"
 *   W7 — "a data engineer can work entirely in code and a beginner entirely on
 *         the canvas, ON THE SAME WORKFLOW"
 *
 * The pure halves (interval arithmetic, DSL round-trip, importers) are tested
 * without a database on purpose: they are the parts a subtle off-by-one would
 * make wrong in a way no integration test notices until a backfill loads the
 * wrong day.
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

const daily = { type: 'schedule' as const, cron: '0 2 * * *', timezone: 'UTC' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-w67@example.com`, password: 'correct-horse-battery', name: 'w67' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
}, 30_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
})

// ── W6: logical time ──────────────────────────────────────────────────────────

describe('W6 logical intervals', () => {
  it('a run fired at a tick covers the window that just CLOSED, not the one starting', () => {
    // Airflow's convention, and the one that makes a re-run deterministic: the
    // 02:00 run processes yesterday 02:00 → today 02:00
    const interval = intervalFor(daily, new Date('2026-03-10T02:00:00Z'))
    expect(interval).toEqual({ start: '2026-03-09T02:00:00.000Z', end: '2026-03-10T02:00:00.000Z' })
  })

  it('a run fired slightly late still belongs to the tick it was late for', () => {
    const interval = intervalFor(daily, new Date('2026-03-10T02:04:31Z'))
    expect(interval?.end).toBe('2026-03-10T02:00:00.000Z')
  })

  it('interval triggers snap to the period grid', () => {
    const interval = intervalFor({ type: 'interval', everySeconds: 3600 }, new Date('2026-03-10T02:41:00Z'))
    expect(interval).toEqual({ start: '2026-03-10T01:00:00.000Z', end: '2026-03-10T02:00:00.000Z' })
  })

  it('§11 open question 1: a trigger with no schedule has NO interval, not a faked one', () => {
    expect(intervalFor({ type: 'webhook', token: 'whk_x' })).toBeNull()
    expect(intervalFor({ type: 'alert', alertRuleId: 'x', on: 'fired' })).toBeNull()
  })

  it('a window expands to one interval per tick, bounded on the interval END', () => {
    const { intervals } = enumerateIntervals(daily, new Date('2026-03-01T00:00:00Z'), new Date('2026-03-08T00:00:00Z'))
    // ticks at 02:00 on the 1st..7th → six PAIRS, one per completed day
    expect(intervals.length).toBe(6)
    expect(intervals[0]).toEqual({ start: '2026-03-01T02:00:00.000Z', end: '2026-03-02T02:00:00.000Z' })
    expect(intervals[intervals.length - 1]!.end).toBe('2026-03-07T02:00:00.000Z')
  })

  it('a window narrower than one period still yields the interval that ends inside it', () => {
    const monthly = { type: 'schedule' as const, cron: '0 0 1 * *', timezone: 'UTC' }
    const { intervals } = enumerateIntervals(monthly, new Date('2026-03-28T00:00:00Z'), new Date('2026-04-02T00:00:00Z'))
    expect(intervals).toEqual([{ start: '2026-03-01T00:00:00.000Z', end: '2026-04-01T00:00:00.000Z' }])
  })

  it('the expansion is capped, and says so rather than silently truncating', () => {
    const hourly = { type: 'schedule' as const, cron: '0 * * * *', timezone: 'UTC' }
    const res = enumerateIntervals(hourly, new Date('2026-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'), 10)
    expect(res.truncated).toBe(true)
    expect(res.intervals.length).toBe(10)
  })
})

// ── W6: backfill ──────────────────────────────────────────────────────────────

describe('W6 backfill', () => {
  const createScheduled = async (overrides: Record<string, unknown> = {}) => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `bf-${run}-${Math.random().toString(36).slice(2, 8)}`,
          trigger: daily,
          tasks: [
            {
              id: 'work',
              name: 'Work',
              needs: [],
              run: { kind: 'script', language: 'nodejs', code: 'result = { ok: true }' },
            },
          ],
          ...overrides,
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    return res.json()
  }

  it('"re-run last month" is a date range: the plan says how many runs BEFORE committing to them', async () => {
    const wf = await createScheduled()
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workflows/${wf.id}/backfill`,
        payload: { from: '2026-03-01T00:00:00Z', to: '2026-03-08T00:00:00Z', dryRun: true },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().totalRuns).toBe(6)
    expect(res.json().intervals[0].start).toBe('2026-03-01T02:00:00.000Z')
  })

  it('creating one materializes every run up front, each carrying its own window', async () => {
    const wf = await createScheduled()
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workflows/${wf.id}/backfill`,
        payload: { from: '2026-03-01T00:00:00Z', to: '2026-03-05T00:00:00Z', maxParallel: 2 },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const backfill = res.json()
    expect(backfill.totalRuns).toBe(3)

    const runs = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/workflows/${wf.id}/runs?backfillId=${backfill.id}` }),
    )
    const items = runs.json().items
    expect(items.length).toBe(3)
    // the point of the whole phase: each run is responsible for a DIFFERENT day
    const windows = items.map((r: { interval: { start: string } }) => r.interval.start).sort()
    expect(new Set(windows).size).toBe(3)
    expect(items.every((r: { trigger: string }) => r.trigger === 'backfill')).toBe(true)

    const detail = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/workflows/${wf.id}/backfills/${backfill.id}` }),
    )
    expect(detail.json().progress.total).toBe(3)
  })

  it('cancelling a backfill cancels the runs it had not released yet', async () => {
    const wf = await createScheduled()
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workflows/${wf.id}/backfill`,
        payload: { from: '2026-04-01T00:00:00Z', to: '2026-04-06T00:00:00Z', maxParallel: 1 },
      }),
    )
    const backfillId = created.json().id
    const canceled = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/workflows/${wf.id}/backfills/${backfillId}/cancel` }),
    )
    expect(canceled.statusCode, canceled.body).toBe(200)
    expect(canceled.json().status).toBe('canceled')
    expect(canceled.json().progress.canceled).toBeGreaterThan(0)
  })

  /**
   * Regression: the dispatcher's cursor must be the INTERVAL of the last run
   * released, not a row offset. A dispatched run leaves `queued` as soon as a
   * worker picks it up, so offsetting by a count skips that many still-queued
   * rows — the runs behind them are never released and the backfill never
   * finishes. This walks two ticks with a settled run in between, which is
   * exactly the shape that stranded them.
   */
  it('the dispatcher releases every run even as earlier ones leave the queue', async () => {
    const wf = await createScheduled()
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workflows/${wf.id}/backfill`,
        payload: { from: '2026-06-01T00:00:00Z', to: '2026-06-07T00:00:00Z', maxParallel: 2 },
      }),
    )
    const backfillId = created.json().id as string
    expect(created.json().totalRuns).toBe(5)

    /** the backfill's runs in the order it releases them (oldest interval first) */
    const orderedRuns = async () =>
      db
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(eq(workflowRuns.backfillId, backfillId))
        .orderBy(asc(workflowRuns.logicalIntervalStart))
    const all = await orderedRuns()
    expect(all.length).toBe(5)

    const dispatchedSoFar = async (): Promise<number> => {
      const res = await app.inject(
        asOwner({ method: 'GET', url: `/api/v1/workflows/${wf.id}/backfills/${backfillId}` }),
      )
      return res.json().dispatchedRuns
    }

    await tickBackfill(backfillId)
    expect(await dispatchedSoFar()).toBe(2)

    // the two released runs leave `queued` — one succeeds, one starts running.
    // That is the state an offset-based cursor mis-reads.
    await db
      .update(workflowRuns)
      .set({ status: 'success', finishedAt: new Date().toISOString() })
      .where(eq(workflowRuns.id, all[0]!.id))
    await db.update(workflowRuns).set({ status: 'running' }).where(eq(workflowRuns.id, all[1]!.id))

    await tickBackfill(backfillId)
    // one slot freed by the settled run, so exactly one more is released
    expect(await dispatchedSoFar()).toBe(3)

    await db
      .update(workflowRuns)
      .set({ status: 'success', finishedAt: new Date().toISOString() })
      .where(eq(workflowRuns.id, all[1]!.id))
    await tickBackfill(backfillId)
    expect(await dispatchedSoFar()).toBe(4)

    // and the runs released are the ones nobody has touched — never a repeat
    const stillQueued = await db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(eq(workflowRuns.backfillId, backfillId), eq(workflowRuns.status, 'queued')))
    expect(stillQueued.length).toBe(3)
  })

  it('a workflow with no schedule has no intervals, and says so instead of guessing', async () => {
    const wf = await createScheduled({ trigger: { type: 'webhook' } })
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workflows/${wf.id}/backfill`,
        payload: { from: '2026-03-01T00:00:00Z', to: '2026-03-08T00:00:00Z', dryRun: true },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('no_interval')
  })

  it('interval coverage names the windows that never ran', async () => {
    const wf = await createScheduled()
    const res = await app.inject(
      asOwner({
        method: 'GET',
        url: `/api/v1/workflows/${wf.id}/intervals?from=2026-05-01T00:00:00Z&to=2026-05-06T00:00:00Z`,
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items.length).toBe(4)
    expect(res.json().missing).toBe(4)
    expect(res.json().items[0].status).toBe('missing')
  })
})

// ── W6: sensors + subworkflows are validated on the way in ────────────────────

describe('W6 sensors and subworkflows', () => {
  it('a sensor that would only ever poke once is a save-time error', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `sensor-${run}`,
          trigger: { type: 'webhook' },
          tasks: [
            {
              id: 'wait',
              name: 'Wait',
              needs: [],
              run: {
                kind: 'sensor',
                check: { type: 'dataset', uri: 'incoming/file.ndjson' },
                pokeSeconds: 600,
                timeoutSeconds: 60,
              },
            },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toContain('only ever check once')
  })

  it('a sensor cannot be shipped to a host — it reads platform state', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `sensor2-${run}`,
          trigger: { type: 'webhook' },
          tasks: [
            {
              id: 'wait',
              name: 'Wait',
              needs: [],
              executor: { kind: 'docker' },
              run: { kind: 'sensor', check: { type: 'dataset', uri: 'x' }, pokeSeconds: 30, timeoutSeconds: 300 },
            },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toContain('always runs inline')
  })

  it('a subworkflow pointing at a workflow that does not exist fails on save, not at 3am', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `sub-${run}`,
          trigger: { type: 'webhook' },
          tasks: [
            {
              id: 'call',
              name: 'Call',
              needs: [],
              run: { kind: 'subworkflow', workflowId: '00000000-0000-0000-0000-000000000000' },
            },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(404)
  })
})

// ── W7: the code tier ─────────────────────────────────────────────────────────

const DEFINITION = {
  name: 'Nightly load',
  trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
  tasks: [
    { id: 'a', name: 'A', needs: [], run: { kind: 'script', language: 'nodejs', code: 'result = 1' } },
    { id: 'b', name: 'B', needs: ['a'], run: { kind: 'script', language: 'python', code: 'result = 2' } },
  ],
}

describe('W7 DSL', () => {
  it('YAML round-trips: what the canvas produced is what the code editor shows', () => {
    const { definition } = fromYaml(toYaml(fromYaml(toYaml(DEFINITION as never)).definition))
    expect(definition.name).toBe('Nightly load')
    expect(definition.tasks.map((t) => t.id)).toEqual(['a', 'b'])
    expect(definition.tasks[1]!.needs).toEqual(['a'])
  })

  it('defaults are not rendered — a code tier full of `onFailure: fail` is noise', () => {
    const yaml = toYaml(fromYaml(toYaml(DEFINITION as never)).definition)
    expect(yaml).not.toContain('onFailure')
    expect(yaml).not.toContain('maxParallelTasks')
    expect(yaml).toContain('cron: 0 2 * * *')
  })

  it('multi-line script bodies stay readable as block scalars', () => {
    const yaml = toYaml(
      fromYaml(
        toYaml({
          ...DEFINITION,
          tasks: [
            {
              id: 'a',
              name: 'A',
              needs: [],
              run: { kind: 'script', language: 'python', code: 'x = 1\ny = 2\nresult = x + y' },
            },
          ],
        } as never),
      ).definition,
    )
    expect(yaml).toContain('code: |')
    expect(yaml).toContain('result = x + y')
  })

  it('a broken graph is a 400 with a location, not a stack trace', () => {
    expect(() => fromYaml('name: x\ntrigger:\n  type: webhook\ntasks:\n  - id: a\n    name: A\n    needs: [ghost]\n    run:\n      kind: script\n      language: nodejs\n      code: "1"')).toThrow(
      /unknown task "ghost"/,
    )
    expect(() => fromYaml('nope: [')).toThrow(/could not parse YAML/)
  })

  it('the diff between two versions is a text diff of the YAML', () => {
    const before = toYaml(fromYaml(toYaml(DEFINITION as never)).definition)
    const after = before.replace('Nightly load', 'Nightly load v2')
    const patch = unifiedDiff(before, after)
    expect(patch).toContain('-name: Nightly load')
    expect(patch).toContain('+name: Nightly load v2')
  })
})

describe('W7 source, versions and templates over the API', () => {
  it('saving as code and reading the canvas give the same graph, and cut a version', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: { ...DEFINITION, name: `dsl-${run}` },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().id
    expect(created.json().version).toBe(1)

    const source = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}/source` }))
    expect(source.statusCode, source.body).toBe(200)
    const yaml = source.json().source as string
    expect(yaml).toContain('id: a')

    const edited = yaml.replace('name: A', 'name: Extract')
    const put = await app.inject(
      asOwner({ method: 'PUT', url: `/api/v1/workflows/${id}/source`, payload: { source: edited } }),
    )
    expect(put.statusCode, put.body).toBe(200)
    // the canvas sees the code edit — one object, two editors
    expect(put.json().workflow.tasks[0].name).toBe('Extract')
    expect(put.json().workflow.version).toBe(2)

    const versions = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}/versions` }))
    expect(versions.json().items.map((v: { version: number }) => v.version)).toEqual([2, 1])

    const diff = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/workflows/${id}/versions/2?diffAgainst=1` }),
    )
    expect(diff.json().diff.patch).toContain('+    name: Extract')

    const rolled = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/workflows/${id}/versions/1/rollback` }),
    )
    expect(rolled.statusCode, rolled.body).toBe(200)
    expect(rolled.json().tasks[0].name).toBe('A')
    expect(rolled.json().version).toBe(3)
  })

  it('an identical re-save does not cut a version — history nobody reads is not history', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/workflows', payload: { ...DEFINITION, name: `noop-${run}` } }),
    )
    const id = created.json().id
    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/workflows/${id}`, payload: { graph: { version: 2, positions: {} } } }),
    )
    expect(patched.json().version).toBe(1)
  })

  it('templates are real graphs, and name the connector slots a workspace must fill', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/workflows/templates' }))
    expect(res.statusCode, res.body).toBe(200)
    const items = res.json().items
    expect(items.length).toBe(5)
    const fanout = items.find((t: { id: string }) => t.id === 'partitioned-batch')
    expect(fanout.tasks.find((t: { id: string }) => t.id === 'process').mapOver.maxConcurrent).toBe(8)
    expect(fanout.placeholders.length).toBeGreaterThan(0)
  })

  it('import returns a DRAFT with its warnings, and only creates when asked', async () => {
    const dag = [
      'with DAG(dag_id="vendor_load", schedule="@daily", catchup=True) as dag:',
      '    extract = PythonOperator(task_id="extract", python_callable=do_extract)',
      '    load = PostgresOperator(task_id="load", sql="select 1")',
      '    extract >> load',
    ].join('\n')

    const preview = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/workflows/import', payload: { format: 'airflow', source: dag } }),
    )
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json().definition.tasks.map((t: { id: string }) => t.id)).toEqual(['extract', 'load'])
    expect(preview.json().definition.tasks[1].needs).toEqual(['extract'])
    expect(preview.json().warnings.length).toBeGreaterThan(0)

    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows/import',
        payload: { format: 'airflow', source: dag, name: `imported-${run}`, create: true },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    // a best-effort translation of someone else's DAG must not start firing
    expect(created.json().workflow.status).toBe('paused')
  })
})

describe('W7 importers', () => {
  it('reads schedule presets, catchup, retries and both arrow directions', () => {
    const { definition, stats } = importAirflow(
      [
        'default_args = {"retries": 3}',
        'with DAG(dag_id="x", schedule="@hourly", catchup=True) as dag:',
        '    a = EmptyOperator(task_id="a")',
        '    b = EmptyOperator(task_id="b")',
        '    c = EmptyOperator(task_id="c")',
        '    b << a',
        '    b >> c',
      ].join('\n'),
    )
    expect(definition.trigger).toEqual({ type: 'schedule', cron: '0 * * * *', timezone: 'UTC' })
    expect(definition.catchup).toBe(true)
    expect(definition.retries).toBe(3)
    expect(definition.tasks.find((t) => t.id === 'b')!.needs).toEqual(['a'])
    expect(definition.tasks.find((t) => t.id === 'c')!.needs).toEqual(['b'])
    expect(stats.edges).toBe(2)
  })

  it('fan-out lists become fan-out edges', () => {
    const { definition } = importAirflow(
      [
        'with DAG(dag_id="x", schedule="@daily") as dag:',
        '    a = EmptyOperator(task_id="a")',
        '    b = EmptyOperator(task_id="b")',
        '    c = EmptyOperator(task_id="c")',
        '    a >> [b, c]',
      ].join('\n'),
    )
    expect(definition.tasks.find((t) => t.id === 'b')!.needs).toEqual(['a'])
    expect(definition.tasks.find((t) => t.id === 'c')!.needs).toEqual(['a'])
  })

  it('an imported cycle is dropped loudly rather than saved as an invalid graph', () => {
    const { definition, warnings } = importAirflow(
      [
        'with DAG(dag_id="x", schedule="@daily") as dag:',
        '    a = EmptyOperator(task_id="a")',
        '    b = EmptyOperator(task_id="b")',
        '    a >> b',
        '    b >> a',
      ].join('\n'),
    )
    expect(definition.tasks.every((t) => t.needs.length === 0)).toBe(true)
    expect(warnings.some((w) => w.includes('cycle detected'))).toBe(true)
  })

  it('Prefect flows import as a chain, and say why', () => {
    const { definition, warnings } = importPrefect(
      ['@task', 'def load():', '    pass', '', '@task', 'def report():', '    pass', '', '@flow(name="nightly")', 'def main():', '    report(load())'].join('\n'),
    )
    expect(definition.name).toBe('nightly')
    expect(definition.tasks.map((t) => t.id)).toEqual(['load', 'report'])
    expect(definition.tasks[1]!.needs).toEqual(['load'])
    expect(warnings.some((w) => w.includes('chain in source order'))).toBe(true)
  })
})
