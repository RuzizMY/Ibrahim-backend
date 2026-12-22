import { config } from '../src/config.js'
import { closeClickHouse } from '../src/lib/clickhouse.js'
import { createRedis } from '../src/redis.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { metricDayCounts, scanMetricPages } from '../src/telemetry-store/es/scan.js'
import {
  backfillMetrics,
  clickhouseExistingIds,
  clickhouseMetricDayCounts,
  clickhouseMetricDisks,
  coldBeforeDay,
  compareDays,
  type BackfillState,
} from '../src/telemetry-store/clickhouse/backfill.js'
import { writeLag } from '../src/telemetry-store/clickhouse/lag.js'
import { clickhouseWriter } from '../src/telemetry-store/clickhouse/writer.js'

/**
 * docs/CLICKHOUSE.md §7.3 / §12 C6 — copy `ibrahim-metrics` history into ClickHouse.
 *
 *   npm run telemetry:backfill-metrics -- --to 2026-11-12T08:00:00Z            # copy, resumable
 *   npm run telemetry:backfill-metrics -- --to <T> --rate 5000 --page-size 2000
 *   npm run telemetry:backfill-metrics -- --to <T> --status                     # progress only
 *   npm run telemetry:backfill-metrics -- --to <T> --verify                     # per-day counts + cold volume
 *   npm run telemetry:backfill-metrics -- --to <T> --restart                    # ignore the cursor (checks every page)
 *
 * `--to` is the instant `TELEMETRY_WRITE_METRICS=dual` went live. Progress is kept in Redis under
 * the run's T, so Ctrl-C and re-running the same command continues where it stopped. Exit code:
 * 0 done / verified, 1 error, 2 verification mismatch, 3 interrupted.
 */

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`)
const int = (name: string, dflt: number, min: number): number => {
  const v = arg(name)
  if (v === undefined) return dflt
  const n = Number(v)
  if (!Number.isInteger(n) || n < min) fail(`--${name} must be an integer ≥ ${min}`)
  return n
}

const toArg = arg('to')
if (!toArg) fail('--to <ISO instant> is required: the moment TELEMETRY_WRITE_METRICS=dual went live')
const to = new Date(toArg)
if (Number.isNaN(to.getTime())) fail(`--to: not an instant: ${toArg}`)
if (!config.CLICKHOUSE_URL) fail('CLICKHOUSE_URL is blank — nothing to backfill into')

const redis = createRedis('backfill-metrics')
const key = `telemetry:backfill:metrics:${to.toISOString()}`
const store = {
  get: async (): Promise<BackfillState | null> => {
    const raw = await redis.get(key)
    return raw ? (JSON.parse(raw) as BackfillState) : null
  },
  // kept 30 days past the last write: long enough to verify and audit, not forever
  set: async (s: BackfillState): Promise<void> => void (await redis.set(key, JSON.stringify(s), 'EX', 30 * 86_400)),
}

const line = (s: BackfillState): string =>
  `pages ${s.pages} · read ${s.read} · written ${s.written} · already there ${s.skippedExisting} · rejected ${s.rejected}` +
  (s.cursor ? ` · at ${new Date(s.cursor.ts).toISOString()}` : '')

async function verify(state: BackfillState | null): Promise<number> {
  // the oldest day straddles the retention edge, where ES ILM and ClickHouse TTL drop on
  // different schedules — compare from the first WHOLE day
  const fromIso = state?.from ?? new Date(Date.now() - 90 * 86_400_000).toISOString()
  const from = Date.parse(`${fromIso.slice(0, 10)}T00:00:00Z`) + 86_400_000
  const end = to.getTime()
  console.error(`comparing per-day counts ${new Date(from).toISOString().slice(0, 10)} … ${to.toISOString()} (ES ${config.ES_URL} vs ClickHouse)…`)
  const [es, ch, disks] = await Promise.all([metricDayCounts(from, end), clickhouseMetricDayCounts(from, end), clickhouseMetricDisks()])
  const v = compareDays(es, ch, disks, coldBeforeDay(Date.now()))
  for (const d of v.days) {
    const pct = Number.isFinite(d.diff) ? `${(d.diff * 100).toFixed(3)}%` : 'ES has none'
    console.log(`${d.ok ? 'ok ' : 'BAD'} ${d.day}  es ${d.es}  clickhouse ${d.clickhouse}  ${pct}`)
  }
  if (v.notYetCold.length) console.log(`not on cold yet (TTL moves run in the background — re-check later): ${v.notYetCold.join(', ')}`)
  if (v.coldTooEarly.length) console.log(`on cold TOO EARLY (check CLICKHOUSE_COLD_AFTER vs the table TTL): ${v.coldTooEarly.join(', ')}`)
  if (state) await store.set({ ...state, verifiedAt: new Date().toISOString(), verifyOk: v.countsOk })
  console.log(v.ok ? 'verified: every day within 0.5 %, old rows on cold' : v.countsOk ? 'counts verified; cold placement not yet' : 'MISMATCH')
  return v.countsOk ? 0 : 2
}

async function main(): Promise<number> {
  if (flag('status')) {
    const s = await store.get()
    console.log(s ? `${s.doneAt ? `done ${s.doneAt}` : `in progress (updated ${s.updatedAt})`} — ${line(s)}` : 'no run recorded for this T')
    return 0
  }
  if (flag('verify')) return verify(await store.get())

  const ac = new AbortController()
  process.once('SIGINT', () => {
    console.error('\nstopping after this page — re-run the same command to continue')
    ac.abort()
  })
  let last = 0
  const state = await backfillMetrics(
    {
      to,
      pageSize: int('page-size', 1_000, 1),
      rate: int('rate', 2_000, 0),
      lateWindowMs: int('late-window-minutes', 60, 0) * 60_000,
      restart: flag('restart'),
      signal: ac.signal,
      onPage: (s) => {
        if (Date.now() - last > 5_000) {
          last = Date.now()
          console.error(line(s))
        }
      },
    },
    {
      scan: scanMetricPages,
      write: (signal, docs, opts) => clickhouseWriter.write(signal, docs, opts),
      existingIds: clickhouseExistingIds,
      reject: async (rejected, dedupToken) => {
        await writeLag(
          {
            version: 1,
            kind: 'rejected',
            signal: 'metrics',
            workspaceId: 'backfill',
            dedupToken,
            failedAt: new Date().toISOString(),
            error: rejected[0]?.error ?? 'rejected',
            count: rejected.length,
            errors: rejected.slice(0, 20).map((r) => r.error),
          },
          rejected.map((r) => r.doc),
        )
      },
      store,
    },
  )
  console.log(`${state.doneAt ? 'done' : 'interrupted'} — ${line(state)}`)
  if (state.firstError) console.log(`first rejection: ${state.firstError} (rows parked under the ClickHouse lag DLQ, *-rejected)`)
  if (!state.doneAt) return 3
  console.log(`next: npm run telemetry:backfill-metrics -- --to ${to.toISOString()} --verify`)
  return 0
}

main()
  .then((code) => (process.exitCode = code))
  .catch((err) => {
    console.error((err as Error).message)
    process.exitCode = 1
  })
  .finally(async () => {
    redis.disconnect()
    await Promise.all([closeClickHouse(), esClient.close()])
  })
