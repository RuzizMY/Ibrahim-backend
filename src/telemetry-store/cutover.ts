import type { ReadMode, WriteMode } from './clickhouse/routing.js'
import type { Scope, Signal, TelemetryReader } from './types.js'

/**
 * docs/CLICKHOUSE.md §7 — the cutover gates, one signal at a time (C5 traces, C6 metrics, then
 * C7 logs, C8 events). The order is fixed by §7.3/§7.5:
 *
 *   es/es ──► WRITE=dual ──► (dual-write long enough; metrics: backfilled + verified)
 *         ──► READ=shadow ──► (7 days of comparisons, ≥ 99 % match, §7.4 budgets met)
 *         ──► READ=clickhouse ──► (7 days with no rollback)
 *         ──► WRITE=clickhouse
 *
 * This file only DECIDES: every input (modes, instants, shadow tallies, measured latencies) is
 * gathered by `scripts/telemetry-cutover.ts` and passed in, so the rules are testable without a
 * cluster. A gate is `ok: true`, `ok: false`, or `ok: null` — not measured — and `null` never
 * counts as passing: "we could not tell" must not read as "nothing is wrong".
 */

export const DAY = 86_400_000

/** §7.3: the dual-write length is the ES retention of the signal (metrics: backfilled instead). */
export function dualMinDays(signal: Signal, logTiers: string[] = []): number {
  if (signal === 'traces') return 14
  if (signal === 'events') return 90
  if (signal === 'metrics') return 0
  const longest = Math.max(0, ...logTiers.map((t) => (/^(\d+)d$/.exec(t) ? Number(t.slice(0, -1)) : 0)))
  return Math.max(30, longest)
}

export const SHADOW_DAYS = 7
export const SHADOW_MIN_MATCH = 0.99
export const READ_SOAK_DAYS = 7
/** C7: strict mode must have held this long, with every refusal in it read by a person */
export const STRICT_DAYS = 14

export type Step = 'write-dual' | 'read-shadow' | 'read-clickhouse' | 'write-clickhouse'

export const STEP_ENV: Record<Step, (s: Signal) => string> = {
  'write-dual': (s) => `TELEMETRY_WRITE_${s.toUpperCase()}=dual`,
  'read-shadow': (s) => `TELEMETRY_READ_${s.toUpperCase()}=shadow`,
  'read-clickhouse': (s) => `TELEMETRY_READ_${s.toUpperCase()}=clickhouse`,
  'write-clickhouse': (s) => `TELEMETRY_WRITE_${s.toUpperCase()}=clickhouse`,
}

export interface Gate {
  name: string
  ok: boolean | null
  detail: string
}

export interface ShadowTally {
  /** comparisons per outcome over the window */
  outcomes: Partial<Record<'match' | 'mismatch' | 'ch_error' | 'skipped', number>>
  /** mismatches + ClickHouse errors per primitive — the classes that must be explained */
  failuresByPrimitive: Record<string, number>
  /** UTC days (yyyy-mm-dd) in the window with at least one comparison */
  daysWithComparisons: string[]
}

/**
 * C7 — the alert-state shadow (`modules/alerts/store-shadow.ts`): one comparison per evaluation of
 * a logs/traces rule while the signal reads `shadow`, keyed by rule.
 */
export interface AlertShadowTally {
  outcomes: Partial<Record<'agree' | 'disagree' | 'ch_error' | 'skipped', number>>
  /** rule id → disagreements */
  disagreeByRule: Record<string, number>
  /** every rule id with at least one agree/disagree */
  comparedRules: string[]
}

export interface BudgetResult {
  name: string
  /** ms; null = no budget (cold range), recorded only */
  budgetMs: number | null
  p95Ms: number | null
  runs: number
  /** why it was not measured */
  error?: string
}

export interface MetricsBackfill {
  to: string
  doneAt?: string
  verifiedAt?: string
  verifyOk?: boolean
}

export interface CutoverInput {
  signal: Signal
  write: WriteMode
  read: ReadMode
  now: number
  clickhouse: { configured: boolean; reachable: boolean | null }
  dualSince?: string
  readSince?: string
  logTiers?: string[]
  iqlStrict?: boolean
  /** metrics only: every recorded backfill run */
  backfills?: MetricsBackfill[]
  shadow?: ShadowTally | null
  budgets?: BudgetResult[] | null
  /** C7: when a worker first booted with TELEMETRY_IQL_STRICT on (absent = unknown) */
  strictSince?: string
  /** C7: strict-mode refusals for this signal over the last STRICT_DAYS, by reason; null = not read */
  strictRefusals?: Record<string, number> | null
  /** logs/traces: the enabled alert rules on this signal — what the alert shadow must cover */
  alertRuleIds?: string[]
  alertShadow?: AlertShadowTally | null
}

export interface CutoverReport {
  signal: Signal
  write: WriteMode
  read: ReadMode
  /** null when the signal is fully on ClickHouse */
  next: { step: Step; env: string } | null
  gates: Gate[]
  /** every gate ok — the next step may be taken */
  eligible: boolean
}

const days = (ms: number): string => `${(ms / DAY).toFixed(1)} d`

function ageGate(name: string, since: string | undefined, minDays: number, now: number, missing: string): Gate {
  if (minDays === 0) return { name, ok: true, detail: 'no minimum' }
  if (!since) return { name, ok: null, detail: missing }
  const age = now - Date.parse(since)
  return { name, ok: age >= minDays * DAY, detail: `${days(age)} since ${since} (need ${minDays} d)` }
}

/** The UTC days of the window ending at `now`, oldest first. The current day counts. */
export function windowDays(now: number, n: number): string[] {
  return Array.from({ length: n }, (_, i) => new Date(now - (n - 1 - i) * DAY).toISOString().slice(0, 10))
}

export function shadowGates(t: ShadowTally | null | undefined, now: number): Gate[] {
  if (!t) return [{ name: 'shadow comparisons', ok: null, detail: 'not read (the metric store could not be queried)' }]
  const match = t.outcomes.match ?? 0
  const failed = (t.outcomes.mismatch ?? 0) + (t.outcomes.ch_error ?? 0)
  const compared = match + failed
  const wanted = windowDays(now, SHADOW_DAYS)
  const have = new Set(t.daysWithComparisons)
  const gaps = wanted.filter((d) => !have.has(d))
  const classes = Object.entries(t.failuresByPrimitive)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `${p} ${n}`)
  return [
    {
      name: `shadow on every one of the last ${SHADOW_DAYS} days`,
      ok: gaps.length === 0,
      detail: gaps.length ? `no comparisons on ${gaps.join(', ')}` : `${wanted[0]} … ${wanted[wanted.length - 1]}`,
    },
    {
      name: `shadow match ≥ ${SHADOW_MIN_MATCH * 100} %`,
      ok: compared === 0 ? null : match / compared >= SHADOW_MIN_MATCH,
      detail:
        compared === 0
          ? 'no comparisons yet'
          : `${((match / compared) * 100).toFixed(2)} % of ${compared} (${failed} failed${t.outcomes.skipped ? `, ${t.outcomes.skipped} skipped — queries only ClickHouse refused` : ''})`,
    },
    {
      // §7.2: "every mismatch class is explained" is a person's job; this lists them
      name: 'mismatch classes explained in docs/CLICKHOUSE.md',
      ok: classes.length === 0 ? true : null,
      detail: classes.length ? `by primitive: ${classes.join(' · ')} — read the sampled diffs (log "ClickHouse differs")` : 'none',
    },
  ]
}

export function budgetGates(b: BudgetResult[] | null | undefined): Gate[] {
  if (!b) return [{ name: '§7.4 budgets', ok: null, detail: 'not measured (run with --bench --workspace <largest>)' }]
  return b.map((r) => ({
    name: `budget: ${r.name}`,
    ok: r.budgetMs === null ? true : r.p95Ms === null ? null : r.p95Ms <= r.budgetMs,
    detail: r.error
      ? `not measured: ${r.error}`
      : `p95 ${r.p95Ms?.toFixed(0)} ms over ${r.runs} runs${r.budgetMs === null ? ' (cold range, recorded only)' : ` (≤ ${r.budgetMs} ms)`}`,
  }))
}

function backfillGate(input: CutoverInput): Gate {
  const name = 'metrics backfilled up to the dual-write start, and verified'
  if (!input.dualSince) return { name, ok: null, detail: 'dual-write start not recorded yet (boot a worker with WRITE_METRICS=dual)' }
  const covering = (input.backfills ?? []).filter((b) => b.doneAt && Date.parse(b.to) >= Date.parse(input.dualSince!))
  if (covering.length === 0) {
    return { name, ok: false, detail: `no finished backfill with --to ≥ ${input.dualSince} (npm run telemetry:backfill-metrics -- --to ${input.dualSince})` }
  }
  const verified = covering.find((b) => b.verifyOk)
  if (verified) return { name, ok: true, detail: `--to ${verified.to}, verified ${verified.verifiedAt}` }
  return { name, ok: false, detail: `finished (--to ${covering[0]!.to}) but not verified: run it again with --verify` }
}

/**
 * C7 — strict mode is the logs precondition: ClickHouse has no `query_string` fallback, so a query
 * lint mode still answers on ES is a 400 there. "≥ 14 d with no UNEXPECTED refusals" is two gates:
 * the length, measured from the worker's record, and the refusals themselves, listed by reason —
 * whether one was expected (a person typing `/regex/` into the bar) is a person's call, so a
 * non-empty list is `?`, never ✓.
 */
export function strictGates(input: CutoverInput): Gate[] {
  if (!input.iqlStrict) {
    return [{ name: `TELEMETRY_IQL_STRICT on for ≥ ${STRICT_DAYS} d`, ok: false, detail: 'off: required before READ_LOGS=clickhouse (C7 step 1)' }]
  }
  const length = ageGate(
    `TELEMETRY_IQL_STRICT on for ≥ ${STRICT_DAYS} d`,
    input.strictSince,
    STRICT_DAYS,
    input.now,
    'strict-since not recorded: it is set when a worker boots with TELEMETRY_IQL_STRICT on — restart one, then wait',
  )
  const r = input.strictRefusals
  const total = r ? Object.values(r).reduce((a, b) => a + b, 0) : 0
  const refusals: Gate = !r
    ? { name: `strict refusals in the last ${STRICT_DAYS} d reviewed`, ok: null, detail: 'not read (the metric store could not be queried)' }
    : total === 0
      ? { name: `strict refusals in the last ${STRICT_DAYS} d reviewed`, ok: true, detail: 'none' }
      : {
          name: `strict refusals in the last ${STRICT_DAYS} d reviewed`,
          ok: null,
          detail: `${total} refused (${Object.entries(r)
            .sort((a, b) => b[1] - a[1])
            .map(([k, n]) => `${k} ${n}`)
            .join(' · ')}) — each is a 400 a user saw; decide whether it was expected, rewrite stored ones (npm run iql:audit)`,
        }
  return [length, refusals]
}

/**
 * C7 — every enabled rule on the signal compared at least once, none disagreeing on state. A
 * ClickHouse error is "could not tell" (`?`), a disagreement is ✗: a rule that would fire on one
 * store and not the other is exactly what the cutover must not change silently.
 */
export function alertShadowGates(signal: Signal, ruleIds: string[] | undefined, t: AlertShadowTally | null | undefined): Gate[] {
  const name = `${signal} alert rules agree on state in shadow`
  if (!ruleIds) return [{ name, ok: null, detail: 'enabled rules not read' }]
  if (ruleIds.length === 0) return [{ name, ok: true, detail: `no enabled ${signal} alert rules — nothing to compare` }]
  if (!t) return [{ name, ok: null, detail: 'not read (the metric store could not be queried)' }]
  const agree = t.outcomes.agree ?? 0
  const disagree = t.outcomes.disagree ?? 0
  const chError = t.outcomes.ch_error ?? 0
  const compared = new Set(t.comparedRules)
  const uncovered = ruleIds.filter((id) => !compared.has(id))
  const bad = Object.entries(t.disagreeByRule)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
  const state: Gate =
    bad.length > 0
      ? { name, ok: false, detail: `${disagree} of ${agree + disagree} disagreed — rules ${bad.map(([id, n]) => `${id} (${n})`).join(', ')}; read the log "alert state shadow: ClickHouse differs"` }
      : chError > 0
        ? { name, ok: null, detail: `${agree} agreed, ${chError} ClickHouse errors — an error is not an answer` }
        : agree === 0
          ? { name, ok: null, detail: 'no rule evaluated during shadow yet' }
          : { name, ok: true, detail: `${agree} evaluations agreed${t.outcomes.skipped ? ` (${t.outcomes.skipped} skipped — queries only ClickHouse refused)` : ''}` }
  return [
    state,
    {
      name: `every enabled ${signal} alert rule compared`,
      ok: uncovered.length === 0 ? true : null,
      detail: uncovered.length === 0 ? `${ruleIds.length} rules` : `${uncovered.length} of ${ruleIds.length} never compared: ${uncovered.slice(0, 10).join(', ')}${uncovered.length > 10 ? ' …' : ''}`,
    },
  ]
}

export function evaluateCutover(input: CutoverInput): CutoverReport {
  const { signal, write, read, now } = input
  const gates: Gate[] = []
  let step: Step | null
  if (write === 'es') {
    step = 'write-dual'
    gates.push(
      { name: 'ClickHouse configured', ok: input.clickhouse.configured, detail: input.clickhouse.configured ? 'CLICKHOUSE_URL set' : 'CLICKHOUSE_URL is blank' },
      {
        name: 'ClickHouse reachable',
        ok: input.clickhouse.reachable,
        detail: input.clickhouse.reachable === null ? 'not checked' : input.clickhouse.reachable ? 'ping ok' : 'no answer',
      },
    )
  } else if (write === 'dual' && read === 'es') {
    step = 'read-shadow'
    gates.push(ageGate('dual-write length', input.dualSince, dualMinDays(signal, input.logTiers), now, 'dual-write start not recorded yet'))
    if (signal === 'metrics') gates.push(backfillGate(input))
  } else if (write === 'dual' && read === 'shadow') {
    step = 'read-clickhouse'
    gates.push(ageGate('dual-write length', input.dualSince, dualMinDays(signal, input.logTiers), now, 'dual-write start not recorded yet'))
    if (signal === 'metrics') gates.push(backfillGate(input))
    gates.push(...shadowGates(input.shadow, now), ...budgetGates(input.budgets))
    if (signal === 'logs' || signal === 'traces') gates.push(...alertShadowGates(signal, input.alertRuleIds, input.alertShadow))
    // §5 / C4: ClickHouse has no query_string fallback, so a lint-mode query ES still answers is a
    // 400 there — logs must be strict first, for ≥ 14 d (C7); the others should be
    if (signal === 'logs') gates.push(...strictGates(input))
    else
      gates.push({
        name: 'TELEMETRY_IQL_STRICT on',
        ok: input.iqlStrict ? true : null,
        detail: input.iqlStrict ? 'strict' : 'off: queries IQL refuses would start failing — check `skipped` above is 0',
      })
  } else if (write === 'dual' && read === 'clickhouse') {
    step = 'write-clickhouse'
    gates.push(
      ageGate(
        `READ=clickhouse for ${READ_SOAK_DAYS} d with no rollback`,
        input.readSince,
        READ_SOAK_DAYS,
        now,
        // recorded by the WORKER at boot (recordStoreModes): absent is unknown, never 0 days
        'read-since not recorded: it is set when a worker boots with READ=clickhouse — restart one, then wait',
      ),
      {
        name: 'rollback after this needs ClickHouse',
        ok: true,
        detail: 'after WRITE=clickhouse, ES stops receiving data: a later rollback to ES loses everything since the switch (§7.5)',
      },
    )
  } else {
    step = null
  }
  return {
    signal,
    write,
    read,
    next: step ? { step, env: STEP_ENV[step](signal) } : null,
    gates,
    eligible: step !== null && gates.length > 0 && gates.every((g) => g.ok === true),
  }
}

// ---- reading the shadow tally ------------------------------------------------------------------

/** One workspace's shadow comparisons for a signal over the last SHADOW_DAYS. */
export async function readShadowTally(reader: TelemetryReader, workspaceId: string, signal: Signal, now: number): Promise<ShadowTally> {
  const from = new Date(Date.parse(`${windowDays(now, SHADOW_DAYS)[0]}T00:00:00Z`)).toISOString()
  const scope: Scope = {
    signal: 'metrics',
    workspaceId,
    from,
    to: new Date(now).toISOString(),
    filters: [
      { field: 'metric', op: 'eq', value: 'telemetry.store.shadow' },
      { field: 'labels.signal', op: 'eq', value: signal },
    ],
  }
  const [byOutcome, byDay] = await Promise.all([
    reader.aggregate(scope, {
      by: [
        { kind: 'terms', field: 'labels.outcome', size: 10 },
        { kind: 'terms', field: 'labels.primitive', size: 20 },
      ],
      measures: {},
    }),
    reader.aggregate(scope, { by: [{ kind: 'time', every: '24h' }], measures: {} }),
  ])
  const t: ShadowTally = { outcomes: {}, failuresByPrimitive: {}, daysWithComparisons: [] }
  for (const r of byOutcome.rows) {
    const outcome = r.key['labels.outcome'] as keyof ShadowTally['outcomes']
    t.outcomes[outcome] = (t.outcomes[outcome] ?? 0) + r.count
    if (outcome === 'mismatch' || outcome === 'ch_error') {
      const p = r.key['labels.primitive'] ?? '?'
      t.failuresByPrimitive[p] = (t.failuresByPrimitive[p] ?? 0) + r.count
    }
  }
  t.daysWithComparisons = byDay.rows.filter((r) => r.count > 0 && r.bucket !== undefined).map((r) => new Date(r.bucket!).toISOString().slice(0, 10))
  return t
}

export function mergeTallies(ts: ShadowTally[]): ShadowTally {
  const out: ShadowTally = { outcomes: {}, failuresByPrimitive: {}, daysWithComparisons: [] }
  const days = new Set<string>()
  for (const t of ts) {
    for (const [k, v] of Object.entries(t.outcomes)) out.outcomes[k as keyof ShadowTally['outcomes']] = (out.outcomes[k as keyof ShadowTally['outcomes']] ?? 0) + (v ?? 0)
    for (const [k, v] of Object.entries(t.failuresByPrimitive)) out.failuresByPrimitive[k] = (out.failuresByPrimitive[k] ?? 0) + v
    t.daysWithComparisons.forEach((d) => days.add(d))
  }
  out.daysWithComparisons = [...days].sort()
  return out
}

/** C7 — one workspace's alert-state comparisons for a signal over the last SHADOW_DAYS. */
export async function readAlertShadowTally(reader: TelemetryReader, workspaceId: string, signal: Signal, now: number): Promise<AlertShadowTally> {
  const res = await reader.aggregate(
    {
      signal: 'metrics',
      workspaceId,
      from: new Date(Date.parse(`${windowDays(now, SHADOW_DAYS)[0]}T00:00:00Z`)).toISOString(),
      to: new Date(now).toISOString(),
      filters: [
        { field: 'metric', op: 'eq', value: 'telemetry.store.alert_shadow' },
        { field: 'labels.signal', op: 'eq', value: signal },
      ],
    },
    {
      by: [
        { kind: 'terms', field: 'labels.outcome', size: 10 },
        { kind: 'terms', field: 'labels.ruleId', size: 1_000 },
      ],
      measures: {},
    },
  )
  const t: AlertShadowTally = { outcomes: {}, disagreeByRule: {}, comparedRules: [] }
  const compared = new Set<string>()
  for (const r of res.rows) {
    const outcome = r.key['labels.outcome'] as keyof AlertShadowTally['outcomes']
    const rule = r.key['labels.ruleId'] ?? '?'
    t.outcomes[outcome] = (t.outcomes[outcome] ?? 0) + r.count
    if (outcome === 'disagree') t.disagreeByRule[rule] = (t.disagreeByRule[rule] ?? 0) + r.count
    if (outcome === 'agree' || outcome === 'disagree') compared.add(rule)
  }
  t.comparedRules = [...compared]
  return t
}

export function mergeAlertTallies(ts: AlertShadowTally[]): AlertShadowTally {
  const out: AlertShadowTally = { outcomes: {}, disagreeByRule: {}, comparedRules: [] }
  const rules = new Set<string>()
  for (const t of ts) {
    for (const [k, v] of Object.entries(t.outcomes)) out.outcomes[k as keyof AlertShadowTally['outcomes']] = (out.outcomes[k as keyof AlertShadowTally['outcomes']] ?? 0) + (v ?? 0)
    for (const [k, v] of Object.entries(t.disagreeByRule)) out.disagreeByRule[k] = (out.disagreeByRule[k] ?? 0) + v
    t.comparedRules.forEach((r) => rules.add(r))
  }
  out.comparedRules = [...rules].sort()
  return out
}

/** C7 — one workspace's strict-mode IQL refusals for a signal over the last STRICT_DAYS, by reason. */
export async function readStrictRefusals(reader: TelemetryReader, workspaceId: string, signal: Signal, now: number): Promise<Record<string, number>> {
  const res = await reader.aggregate(
    {
      signal: 'metrics',
      workspaceId,
      from: new Date(now - STRICT_DAYS * DAY).toISOString(),
      to: new Date(now).toISOString(),
      filters: [
        { field: 'metric', op: 'eq', value: 'telemetry.iql.unsupported' },
        { field: 'labels.signal', op: 'eq', value: signal },
        { field: 'labels.mode', op: 'eq', value: 'strict' },
      ],
    },
    { by: [{ kind: 'terms', field: 'labels.reason', size: 50 }], measures: {} },
  )
  const out: Record<string, number> = {}
  for (const r of res.rows) {
    const reason = r.key['labels.reason'] ?? '?'
    out[reason] = (out[reason] ?? 0) + r.count
  }
  return out
}

// ---- §7.4 budgets, measured on ClickHouse --------------------------------------------------------

export interface Probe {
  name: string
  budgetMs: number | null
  run: () => Promise<unknown>
}

const range = (ws: string, signal: Signal, from: string, to = 'now', extra: Partial<Scope> = {}): Scope => ({ signal, workspaceId: ws, from, to, ...extra })

/**
 * The §7.4 rows a signal is judged by, against the largest workspace. A probe that needs an
 * input (a trace id, a metric name) finds it first on ClickHouse itself, so the bench needs no
 * ES. `coldAfterH` adds the same range-bound probes shifted past CLICKHOUSE_COLD_AFTER, with no
 * budget: §7.4 says cold reads get their own budget, measured and recorded in C5.
 */
export async function budgetProbes(reader: TelemetryReader, signal: Signal, ws: string, opts: { text?: string; coldAfterH?: number } = {}): Promise<Probe[]> {
  const probes: Probe[] = []
  const add = (name: string, budgetMs: number | null, run: () => Promise<unknown>) => probes.push({ name, budgetMs, run })
  const cold = opts.coldAfterH ? `now-${opts.coldAfterH + 24}h` : null
  const coldTo = opts.coldAfterH ? `now-${opts.coldAfterH}h` : null
  if (signal === 'traces') {
    const groups = await reader.traceGroups(range(ws, 'traces', 'now-1h'), 1)
    const traceId = groups.items[0]?.traceId
    add('open trace by id', 150, async () => {
      if (!traceId) throw new Error('no trace in the last hour to open')
      return reader.trace(ws, traceId, 2_000)
    })
    add('trace list, 1 h', 500, () => reader.traceGroups(range(ws, 'traces', 'now-1h'), 50))
    const serverAgg = (s: Scope) =>
      reader.aggregate(
        { ...s, filters: [{ field: 'kind', op: 'eq', value: 'server' }] },
        {
          by: [{ kind: 'terms', field: 'service.name', size: 20 }],
          measures: { errorRate: { fn: 'ratio', where: [{ field: 'status', op: 'eq', value: 'error' }] }, p95: { fn: 'percentile', field: 'durationMs', p: 95 } },
        },
      )
    add('alert / SLO / canary aggregate, 1 h', 300, () => serverAgg(range(ws, 'traces', 'now-1h')))
    if (cold && coldTo) add('trace list, cold day', null, () => reader.traceGroups(range(ws, 'traces', cold, coldTo), 50))
  } else if (signal === 'metrics') {
    const top = await reader.topValues(range(ws, 'metrics', 'now-24h'), ['metric'], 1)
    const metric = top.items.metric?.[0]?.value
    const panel = (s: Scope) =>
      reader.aggregate(
        { ...s, filters: [{ field: 'metric', op: 'eq', value: metric ?? '' }] },
        { by: [{ kind: 'terms', field: 'serviceId', size: 10 }, { kind: 'time', every: '1h' }], measures: { avg: { fn: 'avg', field: 'value' } } },
      )
    add('metric panel, 7 d', 500, () => {
      if (!metric) throw new Error('no metric in the last 24 h')
      return panel(range(ws, 'metrics', 'now-7d'))
    })
    add('alert / SLO aggregate, 1 h', 300, () =>
      reader.aggregate(range(ws, 'metrics', 'now-1h'), {
        by: [{ kind: 'terms', field: 'serviceId', size: 50 }],
        measures: { avg: { fn: 'avg', field: 'value' }, p95: { fn: 'percentile', field: 'value', p: 95 } },
      }),
    )
    if (cold && coldTo) add('metric panel, cold day', null, () => panel(range(ws, 'metrics', cold, coldTo)))
  } else {
    const text = opts.text ?? 'error'
    add(`${signal} search, 15 min`, 300, () => reader.search(range(ws, signal, 'now-15m'), { limit: 100, guarded: true }))
    add(`${signal} search, 7 d free text "${text}"`, 1_500, () => reader.search(range(ws, signal, 'now-7d', 'now', { q: text }), { limit: 100, guarded: true }))
    add(`${signal} histogram, 24 h`, 400, () => reader.histogram(range(ws, signal, 'now-24h'), { interval: '30m' }))
    const facets = signal === 'logs' ? ['severity', 'service.name', 'host.name', 'source', 'k8s.namespace.name'] : ['kind', 'resourceType', 'actor']
    add(`${signal} facets × ${facets.length}, 24 h`, 600, () => reader.topValues(range(ws, signal, 'now-24h'), facets, 10, { guarded: true }))
    if (cold && coldTo) add(`${signal} search, cold day`, null, () => reader.search(range(ws, signal, cold, coldTo, { q: text }), { limit: 100, guarded: true }))
  }
  return probes
}

export const p95 = (xs: number[]): number | null => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!
}

/** Warm once, then `runs` timed calls, one after another (a budget is a single reader's latency). */
export async function measure(probes: Probe[], runs: number, clock: () => number = () => performance.now()): Promise<BudgetResult[]> {
  const out: BudgetResult[] = []
  for (const p of probes) {
    try {
      await p.run()
      const times: number[] = []
      for (let i = 0; i < runs; i++) {
        const t0 = clock()
        await p.run()
        times.push(clock() - t0)
      }
      out.push({ name: p.name, budgetMs: p.budgetMs, p95Ms: p95(times), runs })
    } catch (err) {
      out.push({ name: p.name, budgetMs: p.budgetMs, p95Ms: null, runs: 0, error: (err as Error).message.split('\n')[0] })
    }
  }
  return out
}
