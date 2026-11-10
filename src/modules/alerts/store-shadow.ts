import { pino } from 'pino'
import { config } from '../../config.js'
import { shadowTarget, telemetryWriter, type Signal, type TelemetryReader } from '../../telemetry-store/index.js'
import { evaluateLogsCheck, evaluateTracesCheck, NoAnswerError } from '../telemetry/alerts.js'
import type { AlertCondition } from './schemas.js'

const log = pino({ name: 'alert-store-shadow', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md C7 — "log alert rules evaluated on both during shadow; zero state
 * disagreements". The primitive shadow (§7.2) samples 10 % of reads and compares numbers under a
 * tolerance; a rule is a THRESHOLD over one of those numbers, and two counts within 0.5 % of each
 * other can still sit either side of it. So while a signal reads `shadow`, every evaluation of a
 * `logs` / `traces` rule is replayed on ClickHouse — not sampled, rules are few and each is one
 * aggregate — and the two STATES are compared:
 *
 *   ok · warning · firing    the operator/threshold half applied to each store's value
 *   no_answer                the window held nothing to compute a rate/latency over (NoAnswerError)
 *   error                    the store failed — ES side only; a ClickHouse failure is `ch_error`
 *
 * One `telemetry.store.alert_shadow{signal, outcome, ruleId, es, ch}` point per evaluation, where
 * outcome is `agree` · `disagree` · `ch_error` · `skipped` (a query only ClickHouse refused — the
 * lint-mode fallback ES ran). The replay runs after the evaluation has finished and never reaches
 * the rule: the state ES decided is the one that is saved, notified and escalated.
 */

export type AlertShadowState = 'ok' | 'warning' | 'firing' | 'no_answer' | 'error'
export type AlertShadowOutcome = 'agree' | 'disagree' | 'ch_error' | 'skipped'

/** What the primary (ES) evaluation produced — a value, or the error it threw. */
export type PrimaryResult = { value: number } | { error: unknown }

type Compare = (value: number, operator: AlertCondition['operator'], threshold: number) => boolean

export function stateOf(r: PrimaryResult, condition: AlertCondition, compare: Compare): AlertShadowState {
  if ('error' in r) return r.error instanceof NoAnswerError ? 'no_answer' : 'error'
  if (compare(r.value, condition.operator, condition.threshold)) return 'firing'
  if (condition.warning && compare(r.value, condition.operator, condition.warning.threshold)) return 'warning'
  return 'ok'
}

const signalOf = (condition: AlertCondition): Signal | null =>
  condition.query.kind === 'logs' ? 'logs' : condition.query.kind === 'traces' ? 'traces' : null

async function evaluateOn(reader: TelemetryReader, workspaceId: string, condition: AlertCondition): Promise<number> {
  const { query } = condition
  if (query.kind === 'logs') return evaluateLogsCheck(workspaceId, query, reader)
  if (query.kind === 'traces') return evaluateTracesCheck(workspaceId, query, reader)
  throw new Error(`${query.kind} is not a telemetry condition`)
}

export interface AlertShadowDeps {
  target?: (signal: Signal) => TelemetryReader | null
  emit?: (doc: Record<string, unknown>) => void
  /** test seam: called once a comparison finished */
  onCompared?: (r: { signal: Signal; outcome: AlertShadowOutcome; es: AlertShadowState; ch: AlertShadowState | null }) => void
  /** test seam: run the replay now instead of on the next turn */
  defer?: (fn: () => void) => void
}

/**
 * Called by the evaluator once a tick has its answer. A no-op for every rule that is not a
 * logs/traces condition on a shadowed signal, and for every rule whose ES evaluation failed for
 * a reason that is not "no answer" — there is no state to compare a store failure with.
 */
export function shadowAlertState(
  rule: { id: string; workspaceId: string },
  condition: AlertCondition,
  primary: PrimaryResult,
  compare: Compare,
  deps: AlertShadowDeps = {},
): void {
  const signal = signalOf(condition)
  if (!signal) return
  const ch = (deps.target ?? shadowTarget)(signal)
  if (!ch) return
  const es = stateOf(primary, condition, compare)
  if (es === 'error') return

  const record = (outcome: AlertShadowOutcome, chState: AlertShadowState | null, detail?: string): void => {
    ;(deps.emit ?? ((doc) => telemetryWriter.emit('metrics', doc)))({
      '@timestamp': new Date().toISOString(),
      workspaceId: rule.workspaceId,
      serviceId: 'telemetry-store',
      metric: 'telemetry.store.alert_shadow',
      value: 1,
      labels: { kind: 'telemetry-store', signal, outcome, ruleId: rule.id, es, ch: chState ?? 'none' },
    })
    if (outcome === 'disagree' || outcome === 'ch_error') {
      log.info({ signal, outcome, ruleId: rule.id, workspaceId: rule.workspaceId, es, ch: chState, detail }, 'alert state shadow: ClickHouse differs')
    }
    deps.onCompared?.({ signal, outcome, es, ch: chState })
  }

  ;(deps.defer ?? setImmediate)(() => {
    evaluateOn(ch, rule.workspaceId, condition).then(
      (value) => {
        const chState = stateOf({ value }, condition, compare)
        const esValue = 'value' in primary ? primary.value : null
        record(chState === es ? 'agree' : 'disagree', chState, `es ${esValue} vs clickhouse ${value}`)
      },
      (err: Error & { code?: string; statusCode?: number }) => {
        if (err instanceof NoAnswerError) return record(es === 'no_answer' ? 'agree' : 'disagree', 'no_answer', err.message)
        const skipped = err.code === 'invalid_query' || err.statusCode === 400
        record(skipped ? 'skipped' : 'ch_error', null, err.message)
      },
    )
  })
}
