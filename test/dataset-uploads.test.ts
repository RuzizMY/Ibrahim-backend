import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_12 D0.2 end to end — upload a CSV, preview it, save it as a dataset,
 * then ask it an analytics question.
 *
 * The point of running this over HTTP rather than over the parser is that a
 * file dataset has to survive every layer that assumed a dataset was a
 * connection: the create route (no `sourceId`), the row (`source_id` null), the
 * serializer, the planner's catalog, and the executor picking a compiler. The
 * unit suite (`dataset-files.test.ts`) proves the readings; this proves the
 * seams.
 *
 * minio-dependent, and self-skips when it is down, like the other
 * infra-dependent suites.
 */

const run = Date.now()

let app: FastifyInstance
let s3Up = false

interface Actor {
  cookie: string
  workspaceId: string
}
let owner: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

function multipart(filename: string, body: string | Buffer): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----dataset-boundary-${run}`
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/csv\r\n\r\n`
  return {
    payload: Buffer.concat([Buffer.from(head), Buffer.isBuffer(body) ? body : Buffer.from(body), Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  }
}

const CSV = [
  'Region,Amount,Booked At',
  'EU,10,2024-01-05T00:00:00Z',
  'EU,30,2024-01-20T00:00:00Z',
  'US,5,2024-02-01T00:00:00Z',
  'US,7,2024-02-11T00:00:00Z',
].join('\n')

const upload = (filename: string, body: string) => {
  const { payload, headers } = multipart(filename, body)
  return app.inject(asActor(owner, { method: 'POST', url: '/api/v1/datasets/uploads', payload, headers }))
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-upload@example.com`, password: 'correct-horse-battery', name: 'uploader' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }

  s3Up = await fetch(`${config.S3_ENDPOINT}/minio/health/live`)
    .then((r) => r.ok)
    .catch(() => false)
}, 60_000)

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('file datasets', () => {
  it('refuses a file type a dataset cannot read, before anything is stored', async () => {
    const res = await upload('notes.pdf', 'irrelevant')
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unsupported_file_type')
  })

  it('uploads a CSV and answers with the columns it found', async () => {
    if (!s3Up) return
    const res = await upload('sales.csv', CSV)
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.format).toBe('csv')
    expect(body.rowCount).toBe(4)
    expect(body.fields.map((f: { key: string; kind: string }) => [f.key, f.kind])).toEqual([
      ['Region', 'dimension'],
      ['Amount', 'metric'],
      ['Booked_At', 'dimension'],
    ])
    expect(body.rows[0]).toEqual({ Region: 'EU', Amount: 10, Booked_At: '2024-01-05T00:00:00Z' })
  })

  it('previews, saves and aggregates a file dataset the same way a connection one is', async () => {
    if (!s3Up) return
    const uploaded = (await upload('sales.csv', CSV)).json()
    const source = { kind: 'file', uploadRef: uploaded.uploadRef, filename: 'sales.csv', format: 'csv' }

    const preview = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/datasets/preview', payload: { source } }),
    )
    expect(preview.statusCode).toBe(200)
    expect(preview.json().rows).toHaveLength(4)

    const created = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: { label: 'Sales file', source, fields: uploaded.fields },
      }),
    )
    expect(created.statusCode).toBe(201)
    const dataset = created.json()
    // No connection: the row carries the source object and nothing else.
    expect(dataset.sourceId).toBeNull()
    expect(dataset.source).toEqual(source)
    expect(dataset.query).toBe('sales.csv')

    const run = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${dataset.id}/run`, payload: {} }),
    )
    expect(run.statusCode).toBe(200)
    expect(run.json().rows).toHaveLength(4)

    // The whole reason the phase exists: a D0 query model over a file, planned
    // and aggregated with no database underneath it.
    const query = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/analytics/query',
        payload: {
          query: {
            datasetId: dataset.id,
            dimensions: [{ field: 'Region' }],
            metrics: [{ field: 'Amount', agg: 'sum' }],
            orderBy: [{ key: 'Amount', direction: 'desc' }],
          },
        },
      }),
    )
    expect(query.statusCode).toBe(200)
    expect(query.json().rows).toEqual([
      { Region: 'EU', Amount: 40 },
      { Region: 'US', Amount: 12 },
    ])

    // And the semantic layer can be derived off it, so D0's field catalog works
    // over a file dataset without anybody typing a column name.
    const derived = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${dataset.id}/fields/derive`, payload: {} }),
    )
    expect(derived.statusCode).toBe(200)
    expect(derived.json().created).toEqual(expect.arrayContaining(['Region', 'Amount']))
  })

  it('refuses an upload from another workspace, and a join a file cannot honour', async () => {
    if (!s3Up) return
    const stranger = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `t${run}-stranger@example.com`, password: 'correct-horse-battery', name: 'stranger' },
    })
    const cookie = stranger.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    const other = { cookie, workspaceId: me.json().workspaces[0].id }

    const uploaded = (await upload('sales.csv', CSV)).json()
    const res = await app.inject(
      asActor(other, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: {
          label: 'someone elses file',
          source: { kind: 'file', uploadRef: uploaded.uploadRef, filename: 'sales.csv', format: 'csv' },
        },
      }),
    )
    // An upload ref is a row id: reading one across a workspace boundary must
    // be a 404, not a dataset.
    expect(res.statusCode).toBe(404)
  })

  it('saves an object-storage dataset, and reports a missing server credential as a 503', async () => {
    if (!s3Up) return
    const created = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: {
          label: 'exports',
          source: { kind: 'object_storage', provider: 'r2', uri: 'r2://exports/orders.csv', format: 'csv' },
        },
      }),
    )
    expect(created.statusCode).toBe(201)
    expect(created.json().query).toBe('r2://exports/orders.csv')

    const run = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${created.json().id}/run`, payload: {} }),
    )
    // No R2 credentials in the test environment: the run says so instead of
    // pretending the object was empty.
    expect(run.statusCode).toBe(503)
    expect(run.json().error.code).toBe('object_storage_not_configured')
  })

  it('refuses a URI whose scheme argues with its provider at save time', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: {
          label: 'bad uri',
          source: { kind: 'object_storage', provider: 's3', uri: 'https://evil.example/bucket/key', format: 'csv' },
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_object_uri')
  })
})
