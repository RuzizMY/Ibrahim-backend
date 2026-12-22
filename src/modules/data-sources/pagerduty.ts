import { config as appConfig } from '../../config.js'
import type { Secrets } from './drivers.js'

/**
 * DATADOG_IMPLT_2 O4 — PagerDuty Events API v2.
 *
 * Not a `sendNotification` type on purpose: PagerDuty is not a message, it is an incident
 * with a lifecycle. A trigger has to name a `dedup_key` so a re-send updates the incident
 * instead of opening a second one, and a resolve has to carry the same key — both need the
 * alert, which a generic text message does not have.
 *
 * The routing key lives in the connector's vault secrets like every other credential.
 */

const SEND_TIMEOUT_MS = 15_000

export type PagerDutyAction = 'trigger' | 'acknowledge' | 'resolve'

export interface PagerDutyEvent {
  action: PagerDutyAction
  /** the alert id — one PagerDuty incident per alert, across retries and escalations */
  dedupKey: string
  summary: string
  severity: 'critical' | 'error' | 'warning' | 'info'
  source: string
  link?: string
  details?: Record<string, unknown>
}

export async function sendPagerDutyEvent(secrets: Secrets, event: PagerDutyEvent): Promise<string> {
  const routingKey = secrets.routingKey
  if (!routingKey) throw new Error('pagerduty connector requires the `routingKey` secret')
  const body: Record<string, unknown> = {
    routing_key: routingKey,
    event_action: event.action,
    dedup_key: event.dedupKey,
  }
  // PagerDuty requires `payload` on trigger and ignores it otherwise
  if (event.action === 'trigger') {
    body.payload = {
      // the API refuses a summary past 1024 characters
      summary: event.summary.slice(0, 1024),
      source: event.source,
      severity: event.severity,
      timestamp: new Date().toISOString(),
      custom_details: event.details ?? {},
    }
    if (event.link) body.links = [{ href: event.link, text: 'Open in Ibrahim' }]
  }
  const res = await fetch(appConfig.PAGERDUTY_EVENTS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  const reply = (await res.json().catch(() => ({}))) as { status?: string; message?: string; errors?: string[] }
  if (!res.ok) {
    throw new Error(`pagerduty HTTP ${res.status}: ${reply.errors?.join('; ') ?? reply.message ?? 'rejected'}`)
  }
  return `${event.action} ${event.dedupKey}`
}
