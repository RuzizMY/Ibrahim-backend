import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { and, eq, sql } from 'drizzle-orm'
import { alertRules } from '../src/db/schema/alerts.js'
import { workspaces } from '../src/db/schema/auth.js'
import { configuredLogTiers } from '../src/events/retention.js'
import { clickhouseConfigured, closeClickHouse, pingClickHouse } from '../src/lib/clickhouse.js'
import { createRedis } from '../src/redis.js'
import type { BackfillState } from '../src/telemetry-store/clickhouse/backfill.js'
import { clickhouseReader } from '../src/telemetry-store/clickhouse/reader.js'
import { DUAL_SINCE_KEY, IQL_STRICT_SINCE_KEY, READ_SINCE_KEY, readModes, writeModes } from '../src/telemetry-store/clickhouse/routing.js'
import {
  budgetProbes,
  evaluateCutover,
  measure,
  mergeAlertTallies,
  mergeTallies,
  readAlertShadowTally,
  readShadowTally,
  readStrictRefusals,
  type AlertShadowTally,
  type BudgetResult,
  type CutoverReport,
  type MetricsBackfill,
  type ShadowTally,
} from '../src/telemetry-store/cutover.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { telemetryReader } from '../src/telemetry-store/index.js'
import type { Signal } from '../src/telemetry-store/types.js'

/**
 * docs/CLICKHOUSE.md §7 — "may this signal take its next step?" (C5 traces, C6 metrics, C7, C8).
 *
 *   npm run telemetry:cutover -- --signal traces
 *   npm run telemetry:cutover -- --signal traces --bench --workspace <largest workspace id> [--runs 20] [--cold]
 *   npm run telemetry:cutover -- --signal logs --bench --workspace <id> --text "connection refused"
 *   npm run telemetry:cutover                         # every signal, no bench
 *   … --json
 *
 * Read-only: it reads the live modes from this process's env (run it with the deployment's env),
 * the dual-write / read-since instants the worker records in Redis, the shadow comparisons in the
 * metric store, and — with --bench — times the §7.4 reads on ClickHouse. It never changes a flag.
 * Exit code: 0 eligible · 4 not eligible (or nothing to do) · 1 error.
 */

const SIGNALS: Signal[] = ['traces', 'metrics', 'logs', 'events']
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`)
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

const only = arg('signal')
if (only && !SIGNALS.includes(only as Signal)) fail(`--signal must be one of ${SIGNALS.join(', ')}`)
const signals = only ? [only as Signal] : SIGNALS
const bench = flag('bench')
const benchWs = arg('workspace')
if (bench && !benchWs) fail('--bench needs --workspace <id>: §7.4 budgets are measured on the LARGEST workspace')
const runs = Number(arg('runs') ?? 20)
if (!Number.isInteger(runs) || runs < 1 || runs > 500) fail('--runs must be 1..500')

const redis = createRedis('telemetry-cutover')

async function backfills(): Promise<MetricsBackfill[]> {
  const out: MetricsBackfill[] = []
  let cursor = '0'
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'telemetry:backfill:metrics:*', 'COUNT', 100)
    cursor = next
    for (const k of keys) {
      const raw = await redis.get(k)
      if (!raw) continue
      const s = JSON.parse(raw) as BackfillState
      out.push({ to: s.to, doneAt: s.doneAt, verifiedAt: s.verifiedAt, verifyOk: s.verifyOk })
    }
  } while (cursor !== '0')
  return out
}

async function shadow(signal: Signal, now: number): Promise<ShadowTally | null> {
  try {
    const tallies: ShadowTally[] = []
    for (const id of await workspaceIds()) tallies.push(await readShadowTally(telemetryReader, id, signal, now))
    return mergeTallies(tallies)
  } catch (err) {
    console.error(`shadow tally for ${signal} could not be read: ${(err as Error).message.split('\n')[0]}`)
    return null
  }
}

const workspaceIds = async (): Promise<string[]> => (await db.select({ id: workspaces.id }).from(workspaces)).map((w) => w.id)

/** C7: the enabled rules on this signal — the set the alert-state shadow must have compared */
async function alertRuleIds(signal: Signal): Promise<string[] | undefined> {
  if (signal !== 'logs' && signal !== 'traces') return undefined
  const rows = await db
    .select({ id: alertRules.id })
    .from(alertRules)
    .where(and(eq(alertRules.enabled, true), sql`${alertRules.condition} -> 'query' ->> 'kind' = ${signal}`))
  return rows.map((r) => r.id)
}

async function alertShadow(signal: Signal, now: number): Promise<AlertShadowTally | null | undefined> {
  if (signal !== 'logs' && signal !== 'traces') return undefined
  try {
    const tallies: AlertShadowTally[] = []
    for (const id of await workspaceIds()) tallies.push(await readAlertShadowTally(telemetryReader, id, signal, now))
    return mergeAlertTallies(tallies)
  } catch (err) {
    console.error(`alert shadow tally for ${signal} could not be read: ${(err as Error).message.split('\n')[0]}`)
    return null
  }
}

async function strictRefusals(signal: Signal, now: number): Promise<Record<string, number> | null | undefined> {
  if (signal === 'metrics' || !config.TELEMETRY_IQL_STRICT) return undefined
  try {
    const out: Record<string, number> = {}
    for (const id of await workspaceIds()) {
      for (const [k, n] of Object.entries(await readStrictRefusals(telemetryReader, id, signal, now))) out[k] = (out[k] ?? 0) + n
    }
    return out
  } catch (err) {
    console.error(`strict refusals for ${signal} could not be read: ${(err as Error).message.split('\n')[0]}`)
    return null
  }
}

async function budgets(signal: Signal): Promise<BudgetResult[] | null> {
  if (!bench) return null
  if (!clickhouseConfigured()) return [{ name: '§7.4 budgets', budgetMs: 0, p95Ms: null, runs: 0, error: 'ClickHouse is not configured' }]
  const coldAfterH = flag('cold') ? Number(config.CLICKHOUSE_COLD_AFTER.slice(0, -1)) * (config.CLICKHOUSE_COLD_AFTER.endsWith('d') ? 24 : 1) : undefined
  console.error(`timing ${signal} reads on ClickHouse for ${benchWs} (${runs} runs each, after one warm-up)…`)
  try {
    return await measure(await budgetProbes(clickhouseReader, signal, benchWs!, { text: arg('text'), coldAfterH }), runs)
  } catch (err) {
    return [{ name: '§7.4 budgets', budgetMs: 0, p95Ms: null, runs: 0, error: (err as Error).message.split('\n')[0] }]
  }
}

function print(r: CutoverReport): void {
  console.log(`\n${r.signal}: write=${r.write} read=${r.read}`)
  if (!r.next) {
    console.log('  fully on ClickHouse — nothing left to switch (C9 decommission is next)')
    return
  }
  console.log(`  next: ${r.next.env}`)
  for (const g of r.gates) console.log(`  ${g.ok === true ? '✓' : g.ok === false ? '✗' : '?'} ${g.name} — ${g.detail}`)
  console.log(`  ${r.eligible ? 'ELIGIBLE: every gate passes' : 'not yet (✗ fails, ? not measured — neither counts as passing)'}`)
}

async function main(): Promise<number> {
  const now = Date.now()
  const w = writeModes()
  const r = readModes()
  const configured = clickhouseConfigured()
  const reachable = configured ? await pingClickHouse().catch(() => false) : null
  const fills = signals.includes('metrics') ? await backfills() : []
  const strictSince = (await redis.get(IQL_STRICT_SINCE_KEY)) ?? undefined
  const reports: CutoverReport[] = []
  for (const signal of signals) {
    const [dualSince, readSince] = await Promise.all([redis.get(DUAL_SINCE_KEY(signal)), redis.get(READ_SINCE_KEY(signal))])
    const atShadow = w[signal] === 'dual' && r[signal] === 'shadow'
    reports.push(
      evaluateCutover({
        signal,
        write: w[signal],
        read: r[signal],
        now,
        clickhouse: { configured, reachable },
        dualSince: dualSince ?? undefined,
        readSince: readSince ?? undefined,
        logTiers: configuredLogTiers(),
        iqlStrict: config.TELEMETRY_IQL_STRICT,
        backfills: fills,
        shadow: atShadow ? await shadow(signal, now) : undefined,
        budgets: atShadow ? await budgets(signal) : undefined,
        strictSince,
        strictRefusals: atShadow ? await strictRefusals(signal, now) : undefined,
        alertRuleIds: atShadow ? await alertRuleIds(signal) : undefined,
        alertShadow: atShadow ? await alertShadow(signal, now) : undefined,
      }),
    )
  }
  if (flag('json')) console.log(JSON.stringify(reports, null, 2))
  else reports.forEach(print)
  return reports.length > 0 && reports.every((x) => x.eligible) ? 0 : 4
}

main()
  .then((code) => (process.exitCode = code))
  .catch((err) => {
    console.error((err as Error).message)
    process.exitCode = 1
  })
  .finally(async () => {
    redis.disconnect()
    await Promise.all([closeClickHouse(), esClient.close(), closeDb()])
  })
