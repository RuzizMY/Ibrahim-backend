import { afterEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { platformEsInUse, readModes, writeModes } from '../src/telemetry-store/modes.js'
import { assertWriteModes } from '../src/telemetry-store/clickhouse/routing.js'

type Mutable = Record<string, unknown>
const cfg = config as unknown as Mutable
const KEYS = ['TELEMETRY_STORE', ...['LOGS', 'TRACES', 'METRICS', 'EVENTS'].flatMap((s) => [`TELEMETRY_WRITE_${s}`, `TELEMETRY_READ_${s}`])]
const saved = Object.fromEntries(KEYS.map((k) => [k, cfg[k]]))
const set = (v: Record<string, unknown>) => {
  for (const k of KEYS.slice(1)) cfg[k] = undefined
  Object.assign(cfg, v)
}
afterEach(() => Object.assign(cfg, saved))

describe('TELEMETRY_STORE', () => {
  it('es: everything on Elasticsearch', () => {
    set({ TELEMETRY_STORE: 'es' })
    expect(Object.values(writeModes())).toEqual(['es', 'es', 'es', 'es'])
    expect(Object.values(readModes())).toEqual(['es', 'es', 'es', 'es'])
    expect(platformEsInUse()).toBe(true)
    expect(() => assertWriteModes(undefined, true)).not.toThrow()
  })

  it('dual: write both, read Elasticsearch', () => {
    set({ TELEMETRY_STORE: 'dual' })
    expect(Object.values(writeModes())).toEqual(['dual', 'dual', 'dual', 'dual'])
    expect(Object.values(readModes())).toEqual(['es', 'es', 'es', 'es'])
    expect(platformEsInUse()).toBe(true)
    expect(() => assertWriteModes(undefined, true)).not.toThrow()
    expect(() => assertWriteModes(undefined, false)).toThrow(/CLICKHOUSE_URL is blank/)
  })

  it('clickhouse: Elasticsearch not in use', () => {
    set({ TELEMETRY_STORE: 'clickhouse' })
    expect(Object.values(writeModes())).toEqual(['clickhouse', 'clickhouse', 'clickhouse', 'clickhouse'])
    expect(Object.values(readModes())).toEqual(['clickhouse', 'clickhouse', 'clickhouse', 'clickhouse'])
    expect(platformEsInUse()).toBe(false)
    expect(() => assertWriteModes(undefined, true)).not.toThrow()
  })

  it('a per-signal flag overrides the store', () => {
    set({ TELEMETRY_STORE: 'clickhouse', TELEMETRY_WRITE_LOGS: 'dual', TELEMETRY_READ_LOGS: 'es' })
    expect(writeModes().logs).toBe('dual')
    expect(readModes().logs).toBe('es')
    expect(writeModes().traces).toBe('clickhouse')
    expect(platformEsInUse()).toBe(true)
  })
})
