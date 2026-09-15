import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { renderCollectors } from '../src/modules/telemetry/collectors.js'
import { normalizeOtlpLogs, normalizeRawLog } from '../src/modules/telemetry/normalize.js'
import { decodeOtlp } from '../src/modules/telemetry/otlp-proto.js'
import { addValue, PIPELINE_FILE } from '../src/modules/telemetry/render/pipeline.js'
import {
  collectorConfigSchema,
  rawLogRecordSchema,
  type LogDocument,
} from '../src/modules/telemetry/schemas.js'

/**
 * DATADOG_IMPLT_2 A2 — the gate for A3: a line tailed by the agent's embedded pipeline and
 * shipped over OTLP must index as the SAME document as that line tailed by Fluent Bit and
 * POSTed to `/telemetry/logs`.
 *
 * The pipeline side is not hand-built. `fixtures/otlp/pipeline-logs.pb` is what the REAL
 * embedded collector exported — agent-go's `TestPipelineShipsLogSources` running
 * render/pipeline.ts output over real files (regenerate with
 * `IBRAHIM_PARITY_FIXTURES=<this dir> go test -run TestPipelineShipsLogSources`). It is
 * decoded with the route's own `decodeOtlp`, then normalized with the route's own
 * `normalizeOtlpLogs`.
 *
 * The Fluent Bit side is written out by hand from what `render/fluentbit.ts` produces for the
 * same source — `Path_Key sourcePath`, the `record_modifier` `ibr_*` + `source` keys, the
 * resource block, `Json_date_key @timestamp` — deliberately NOT derived from the pipeline
 * record, or the comparison would be circular. It goes through the raw route's own
 * `rawLogRecordSchema` + `normalizeRawLog`.
 *
 * Two inputs cannot come out of a laptop run and are completed by hand, each saying so:
 * journald (the receiver needs `journalctl`) and pod enrichment (k8sattributes needs an API
 * server — the path-derived pod/namespace/uid/container ARE real).
 */

type Kv = { key: string; value: Record<string, unknown> }
type OtlpRecord = { body?: Record<string, unknown>; attributes?: Kv[]; timeUnixNano?: string; observedTimeUnixNano?: string }
type OtlpLogs = { resourceLogs: Array<{ resource?: { attributes?: Kv[] }; scopeLogs: Array<{ logRecords: OtlpRecord[] }> }> }

const fixture = (): OtlpLogs =>
  decodeOtlp('logs', readFileSync(new URL('./fixtures/otlp/pipeline-logs.pb', import.meta.url))) as OtlpLogs

const str = (kvs: Kv[] | undefined, key: string): string | undefined =>
  kvs?.find((kv) => kv.key === key)?.value?.stringValue as string | undefined

/** One exported record, alone in its own export request — exactly what the route would see. */
function isolate(logs: OtlpLogs, body: string): { payload: OtlpLogs; record: OtlpRecord; resource: Kv[] } {
  for (const rl of logs.resourceLogs) {
    for (const sl of rl.scopeLogs) {
      const record = sl.logRecords.find((r) => r.body?.stringValue === body)
      if (record) {
        const resource = rl.resource?.attributes ?? []
        return { payload: { resourceLogs: [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] }] }, record, resource }
      }
    }
  }
  throw new Error(`fixture has no record with body ${JSON.stringify(body)}`)
}

const recordMillis = (r: OtlpRecord): number => {
  const nanos = r.timeUnixNano && r.timeUnixNano !== '0' ? r.timeUnixNano : r.observedTimeUnixNano!
  return Number(BigInt(nanos) / 1_000_000n)
}

function viaPipeline(payload: OtlpLogs, ctx: typeof CTX): LogDocument {
  const docs = normalizeOtlpLogs(payload, ctx)
  expect(docs).toHaveLength(1)
  return docs[0]!
}

/** What `/telemetry/logs` does with one record: validate, then normalize. */
function viaFluentBit(record: Record<string, unknown>, ctx: typeof CTX): LogDocument {
  const parsed = rawLogRecordSchema.safeParse(record)
  expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
  return normalizeRawLog(parsed.data!, ctx)
}

let CTX = { workspaceId: 'ws-1', nodeId: 'node-1', receivedAt: 0 }
const ctxFor = (r: OtlpRecord) => (CTX = { ...CTX, receivedAt: recordMillis(r) + 1000 })

/** `record_modifier` keys every Fluent Bit record for a source carries, plus the resource block */
const fluentBitBase = (r: OtlpRecord, path: string | undefined) => ({
  '@timestamp': new Date(recordMillis(r)).toISOString(),
  ...(path ? { sourcePath: path } : {}),
  'k8s.cluster.name': 'lab',
})

describe('A2 parity — pipeline OTLP and Fluent Bit produce the same document', () => {
  const logs = fixture()

  it('plain line (format auto)', () => {
    const { payload, record } = isolate(logs, '2026-09-15T01:02:03.456Z INFO listening on 3000')
    const ctx = ctxFor(record)
    const fb = viaFluentBit(
      {
        ...fluentBitBase(record, str(record.attributes, 'log.file.path')),
        log: '2026-09-15T01:02:03.456Z INFO listening on 3000',
        ibr_source_id: 'plain',
        ibr_service_name: 'api $HOME',
        ibr_environment: 'production',
        ibr_format: 'auto',
        source: 'file',
      },
      ctx,
    )
    const doc = viaPipeline(payload, ctx)
    expect(doc).toEqual(fb)
    expect(doc).toMatchObject({ source: 'file', sourceId: 'plain', 'service.name': 'api $HOME', severity: 'INFO', 'k8s.cluster.name': 'lab' })
    expect(doc.sourcePath).toMatch(/plain\/app\.log$/)
  })

  it('JSON line', () => {
    const body = '{"level":"error","msg":"db down","user":"u1"}'
    const { payload, record } = isolate(logs, body)
    const ctx = ctxFor(record)
    const fb = viaFluentBit(
      {
        ...fluentBitBase(record, str(record.attributes, 'log.file.path')),
        log: body,
        ibr_source_id: 'json',
        ibr_service_name: 'EXPR(env("IBRAHIM_AGENT_TOKEN"))',
        ibr_environment: 'production',
        ibr_format: 'json',
        ibr_app_id: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
        source: 'file',
      },
      ctx,
    )
    const doc = viaPipeline(payload, ctx)
    expect(doc).toEqual(fb)
    expect(doc).toMatchObject({ body: 'db down', severity: 'ERROR', appId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f' })
    expect(doc.attributes.user).toBe('u1')
  })

  it('java multiline entry', () => {
    const body =
      'java.lang.IllegalStateException: boom\n\tat com.acme.Api.handle(Api.java:42)\nCaused by: java.io.IOException: reset\n\t... 3 more'
    const { payload, record } = isolate(logs, body)
    const ctx = ctxFor(record)
    const fb = viaFluentBit(
      {
        ...fluentBitBase(record, str(record.attributes, 'log.file.path')),
        log: body,
        ibr_source_id: 'java',
        ibr_service_name: 'billing',
        ibr_environment: 'staging',
        ibr_format: 'auto',
        source: 'file',
      },
      ctx,
    )
    expect(viaPipeline(payload, ctx)).toEqual(fb)
  })

  it('docker json-file line — container id from the path', () => {
    const body = '{"log":"GET /health 200\\n","stream":"stdout","time":"2026-09-15T01:02:06.000000000Z"}'
    const { payload, record } = isolate(logs, body)
    const ctx = ctxFor(record)
    const fb = viaFluentBit(
      {
        ...fluentBitBase(record, str(record.attributes, 'log.file.path')),
        log: body,
        ibr_source_id: 'docker-containers',
        ibr_environment: 'production',
        ibr_format: 'docker',
        source: 'docker',
      },
      ctx,
    )
    const doc = viaPipeline(payload, ctx)
    expect(doc).toEqual(fb)
    expect(doc).toMatchObject({ source: 'docker', body: 'GET /health 200' })
    expect(doc.attributes['container.id']).toBe('3f4e5d6c7b8a99887766554433221100ffeeddccbbaa00112233445566778899')
  })

  it('kubernetes CRI log with P fragments — stitched, pod identity from the path, labels from enrichment', () => {
    const { payload, record, resource } = isolate(logs, 'hello partial world')
    const ctx = ctxFor(record)
    // what k8sattributes/logs would add against a real API server (hand-completed — see header)
    const enrichment: Record<string, string> = {
      'container.id': 'c0ffee0000000000000000000000000000000000000000000000000000000001',
      'container.image.name': 'ghcr.io/acme/web',
      'k8s.node.name': 'node-a',
      'k8s.pod.label.app.kubernetes.io/name': 'web',
      'k8s.pod.label.ibrahim.io/environment': 'canary',
      'k8s.pod.label.ibrahim.io/app-id': '11111111-2222-4333-8444-555555555555',
    }
    resource.push(...Object.entries(enrichment).map(([key, v]) => ({ key, value: { stringValue: v } })))
    const kv = [...resource, ...(record.attributes ?? [])]

    const fb = viaFluentBit(
      {
        ...fluentBitBase(record, str(record.attributes, 'log.file.path')),
        // Fluent Bit's `cri` multiline parser: the stitched message, its stream and flag
        log: 'hello partial world',
        stream: 'stdout',
        ...(str(record.attributes, 'logtag') ? { _p: str(record.attributes, 'logtag') } : {}),
        kubernetes: {
          namespace_name: str(kv, 'k8s.namespace.name'),
          pod_name: str(kv, 'k8s.pod.name'),
          container_name: str(kv, 'k8s.container.name'),
          pod_id: str(kv, 'k8s.pod.uid'),
          docker_id: enrichment['container.id'],
          container_image: enrichment['container.image.name'],
          host: enrichment['k8s.node.name'],
          labels: {
            'app.kubernetes.io/name': 'web',
            'ibrahim.io/environment': 'canary',
            'ibrahim.io/app-id': '11111111-2222-4333-8444-555555555555',
          },
        },
        ibr_source_id: 'kube-containers',
        ibr_environment: 'production',
        ibr_format: 'cri',
        source: 'kubernetes',
      },
      ctx,
    )
    const doc = viaPipeline(payload, ctx)
    expect(doc).toEqual(fb)
    expect(doc).toMatchObject({
      source: 'kubernetes',
      body: 'hello partial world',
      'k8s.pod.name': 'web-7d9',
      'k8s.namespace.name': 'default',
      'k8s.container.name': 'app',
      'container.name': 'app',
      'service.name': 'web',
      environment: 'canary',
      appId: '11111111-2222-4333-8444-555555555555',
      'host.name': 'node-a',
    })
    expect(doc.attributes['k8s.pod.label.app.kubernetes.io/name']).toBe('web')
  })

  it('journald record — body is MESSAGE, severity from PRIORITY', () => {
    // the journald receiver's shape, hand-built (see header): the journal entry as a map body
    const realtime = 1757898130000000n // micros
    const record: OtlpRecord = {
      timeUnixNano: String(realtime * 1000n),
      observedTimeUnixNano: String(realtime * 1000n + 5000n),
      body: {
        kvlistValue: {
          values: [
            { key: 'MESSAGE', value: { stringValue: 'upstream timed out' } },
            { key: 'PRIORITY', value: { stringValue: '3' } },
            { key: '_SYSTEMD_UNIT', value: { stringValue: 'nginx.service' } },
            { key: '_HOSTNAME', value: { stringValue: 'web-1' } },
            { key: '__CURSOR', value: { stringValue: 's=abc;i=1' } },
            { key: '__REALTIME_TIMESTAMP', value: { stringValue: String(realtime) } },
          ],
        },
      },
      attributes: [
        { key: 'ibr_source_id', value: { stringValue: 'sys' } },
        { key: 'ibr_service_name', value: { stringValue: 'nginx' } },
        { key: 'ibr_environment', value: { stringValue: 'production' } },
        { key: 'ibr_format', value: { stringValue: 'auto' } },
        { key: 'ibr_source_kind', value: { stringValue: 'journald' } },
      ],
    }
    const ctx = ctxFor(record)
    const payload = { resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: [record] }] }] }
    const fb = viaFluentBit(
      {
        '@timestamp': new Date(recordMillis(record)).toISOString(),
        MESSAGE: 'upstream timed out',
        PRIORITY: '3',
        _SYSTEMD_UNIT: 'nginx.service',
        _HOSTNAME: 'web-1',
        ibr_source_id: 'sys',
        ibr_service_name: 'nginx',
        ibr_environment: 'production',
        ibr_format: 'auto',
        source: 'journald',
      },
      ctx,
    )
    const doc = viaPipeline(payload, ctx)
    expect(doc).toEqual(fb)
    expect(doc).toMatchObject({ source: 'journald', body: 'upstream timed out', severity: 'ERROR', 'service.name': 'nginx' })
    expect(doc.attributes).not.toHaveProperty('__CURSOR')
  })
})

describe('A2 — what is not a source record stays a plain OTLP log', () => {
  const record = (attrs: Kv[]) => ({
    resourceLogs: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }] },
        scopeLogs: [{ logRecords: [{ timeUnixNano: '1757898130000000000', body: { stringValue: 'paid' }, attributes: attrs }] }],
      },
    ],
  })
  const ctx = { workspaceId: 'ws-1', nodeId: null, receivedAt: 1757898130000 }

  it("an application's OTLP log carries no binding and is untouched", () => {
    const [doc] = normalizeOtlpLogs(record([]), ctx)
    expect(doc).toMatchObject({ source: 'otlp', body: 'paid', 'service.name': 'checkout' })
  })

  it('a binding the raw route would refuse is kept as an OTLP log, not dropped', () => {
    const [doc] = normalizeOtlpLogs(
      record([
        { key: 'ibr_source_id', value: { stringValue: 'app' } },
        { key: 'ibr_app_id', value: { stringValue: 'not-a-uuid' } },
      ]),
      ctx,
    )
    expect(doc).toMatchObject({ source: 'otlp', body: 'paid' })
  })
})

describe('A2 — renderCollectors picks the shape per node', () => {
  const cfg = collectorConfigSchema.parse({
    platform: 'kubernetes',
    otlp: { enabled: true, grpcPort: 4317, httpPort: 4318, sampling: { enabled: true, percent: 20, slowMs: 1000 } },
    resource: { 'k8s.cluster.name': 'prod' },
    sources: [{ id: 'kube-containers', kind: 'kubernetes', format: 'cri', multiline: 'cri' }],
  })

  it('a legacy agent gets the two files, a capable one gets only pipeline.yaml', () => {
    const legacy = renderCollectors(cfg, 3)
    expect(Object.keys(legacy.files).sort()).toEqual(['fluent-bit.conf', 'otelcol.yaml'])
    expect(renderCollectors(cfg, 3, { pipelineLogs: false })).toEqual(legacy)
    const capable = renderCollectors(cfg, 3, { pipelineLogs: true })
    expect(Object.keys(capable.files)).toEqual([PIPELINE_FILE])
    expect(capable.hash).not.toBe(legacy.hash)
  })

  it("the pipeline's OTLP half is the otelcol renderer's, block for block", () => {
    const otelcol = parse(renderCollectors(cfg, 3).files['otelcol.yaml']!)
    const pipeline = parse(renderCollectors(cfg, 3, { pipelineLogs: true }).files[PIPELINE_FILE]!)
    expect(pipeline.receivers.otlp).toEqual(otelcol.receivers.otlp)
    expect(pipeline.exporters).toEqual(otelcol.exporters)
    for (const name of ['traces', 'logs', 'metrics']) {
      expect(pipeline.service.pipelines[name]).toEqual(otelcol.service.pipelines[name])
    }
    for (const name of Object.keys(otelcol.processors)) {
      expect(pipeline.processors[name]).toEqual(otelcol.processors[name])
    }
    expect(pipeline.service.pipelines['logs/sources']).toEqual({
      receivers: ['filelog/kube-containers'],
      processors: ['memory_limiter', 'k8sattributes/logs', 'resource/ibrahim', 'batch'],
      exporters: ['otlphttp/ibrahim'],
    })
    expect(pipeline.extensions['file_storage/ibrahim'].directory).toMatch(/\/pipeline$/)
  })

  it('nothing to collect renders nothing in either shape', () => {
    const empty = collectorConfigSchema.parse({})
    expect(renderCollectors(empty, 1, { pipelineLogs: true }).files).toEqual({})
    expect(renderCollectors(empty, 1).files).toEqual({})
  })

  it('operator-typed values stay literal through the resolver and the add operator', () => {
    expect(addValue('api $HOME')).toBe('api $$HOME')
    expect(addValue('EXPR(env("IBRAHIM_AGENT_TOKEN"))')).toBe('EXPR("EXPR(env(\\"IBRAHIM_AGENT_TOKEN\\"))")')
    expect(addValue('billing')).toBe('billing')
  })
})
