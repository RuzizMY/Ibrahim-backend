import { and, asc, desc, eq, gte, inArray, lte, or } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { applications } from '../../db/schema/applications.js'
import { deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { monitoredServices } from '../../db/schema/observe.js'
import {
  supportCaseEvents,
  supportCaseEvidence,
  supportCaseLinks,
  supportCaseMessages,
} from '../../db/schema/support.js'
import { searchLogs } from '../telemetry/search.js'
import { getTrace, searchTraces } from '../telemetry/traces.js'
import type { CaseRow } from './service.js'

/**
 * PLAN_10 Phase 6 — observability and deployment correlation.
 *
 * This module connects a case to signals Ibrahim *already* collects. It reads
 * through the owning modules' own loaders (telemetry search/traces, deployments,
 * alerts) and stores nothing but a link row plus the snapshot taken at link time.
 * There is no second observability store here, and there is no place in this file
 * where a correlation becomes a conclusion: every candidate carries the signals
 * that produced it and a confidence, and the case page says "correlation" out
 * loud. A deployment that landed four minutes before the first symptom is
 * evidence worth showing, not a cause.
 */

const log = pino({ name: 'support-correlation', level: config.LOG_LEVEL })

export type LinkTargetType =
  | 'case'
  | 'log'
  | 'trace'
  | 'deployment'
  | 'alert'
  | 'application'
  | 'service'
  | 'pod'
  | 'dashboard'
  /** a git commit in an application's repository — chosen, never suggested */
  | 'commit'

/** How far back from the first symptom a deployment can still be a candidate. */
const DEPLOY_WINDOW_MINUTES = 180
/** Alerts firing inside ± this window of the first symptom are candidates. */
const ALERT_WINDOW_MINUTES = 60
/** Telemetry lookback when a case carries no correlation id of its own. */
const LOG_WINDOW_MINUTES = 60

const minutes = (n: number) => n * 60_000
const iso = (ms: number) => new Date(ms).toISOString()

// ── identifier extraction ───────────────────────────────────────────────────

/**
 * A 32- or 16-hex OTel id, or a uuid-shaped request id. Anchored with word
 * boundaries so a long base64 blob in a stack trace does not donate a "trace id".
 */
const HEX_ID = /\b([0-9a-f]{32}|[0-9a-f]{16})\b/gi
const UUID_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
/** `traceparent: 00-<trace>-<span>-01` — the id is the second field, not the first. */
const TRACEPARENT = /\b00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}\b/gi
/** header/field spellings that name a correlation id in prose or JSON */
const LABELLED = /\b(?:trace[-_ ]?id|traceparent|x[-_]request[-_]id|request[-_]id|correlation[-_]id)\b["'\s:=]{1,4}([A-Za-z0-9._-]{8,64})/gi

export interface ExtractedIds {
  traceIds: string[]
  requestIds: string[]
  /** urls / endpoints seen failing in the evidence — matched against traces later */
  endpoints: string[]
  /** http statuses ≥ 400 observed in the evidence */
  errorStatuses: number[]
  /** free-text error messages worth full-text searching the log store for */
  errorMessages: string[]
}

const push = (set: Set<string>, value: unknown, max = 12) => {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text && set.size < max) set.add(text)
}

/**
 * Pull correlation identifiers out of everything the case already holds: the
 * description, the conversation, and — the richest source by far — the browser
 * SDK's captured network table and console errors.
 */
export async function extractCaseIds(workspaceId: string, row: CaseRow): Promise<ExtractedIds> {
  const traceIds = new Set<string>()
  const requestIds = new Set<string>()
  const endpoints = new Set<string>()
  const errorStatuses = new Set<number>()
  const errorMessages = new Set<string>()

  const scanText = (text: string | null | undefined) => {
    if (!text) return
    const body = text.length > 20_000 ? text.slice(0, 20_000) : text
    for (const m of body.matchAll(TRACEPARENT)) push(traceIds, m[1]?.toLowerCase())
    for (const m of body.matchAll(LABELLED)) {
      const value = m[1] ?? ''
      if (/^[0-9a-f]{32}$/i.test(value)) push(traceIds, value.toLowerCase())
      else push(requestIds, value)
    }
    for (const m of body.matchAll(HEX_ID)) push(traceIds, m[1]?.toLowerCase())
    for (const m of body.matchAll(UUID_ID)) push(requestIds, m[0])
  }

  scanText(row.title)
  scanText(row.description)

  const messages = await db
    .select({ body: supportCaseMessages.body })
    .from(supportCaseMessages)
    .where(and(eq(supportCaseMessages.caseId, row.id), eq(supportCaseMessages.workspaceId, workspaceId)))
    .orderBy(desc(supportCaseMessages.createdAt))
    .limit(30)
  for (const message of messages) scanText(message.body)

  const evidence = await db
    .select({ payload: supportCaseEvidence.payload, createdAt: supportCaseEvidence.createdAt })
    .from(supportCaseEvidence)
    .where(and(eq(supportCaseEvidence.caseId, row.id), eq(supportCaseEvidence.workspaceId, workspaceId)))
    .orderBy(asc(supportCaseEvidence.createdAt))
    .limit(20)

  for (const item of evidence) {
    const payload = item.payload as {
      page?: Record<string, unknown>
      errors?: Array<Record<string, unknown>>
      console?: Array<Record<string, unknown>>
      network?: Array<Record<string, unknown>>
    }
    scanText(typeof payload.page?.url === 'string' ? payload.page.url : '')
    for (const entry of payload.errors ?? []) {
      push(errorMessages, entry.message, 8)
      scanText(typeof entry.message === 'string' ? entry.message : '')
      scanText(typeof entry.stack === 'string' ? entry.stack : '')
    }
    for (const entry of (payload.console ?? []).slice(-60)) {
      if (entry.level === 'error' || entry.level === 'warn') scanText(String(entry.text ?? entry.message ?? ''))
    }
    for (const entry of payload.network ?? []) {
      const status = Number(entry.status ?? 0)
      const failed = status >= 400 || Boolean(entry.error)
      // an id on a *successful* request is noise; a failing call is the lead
      if (!failed) continue
      if (status >= 400) errorStatuses.add(status)
      push(endpoints, entry.url, 10)
      for (const key of ['traceId', 'trace_id', 'traceparent', 'requestId', 'request_id', 'correlationId']) {
        const value = entry[key]
        if (typeof value !== 'string') continue
        const traceparent = /^00-([0-9a-f]{32})-/i.exec(value)
        if (traceparent) push(traceIds, traceparent[1]!.toLowerCase())
        else if (/^[0-9a-f]{32}$/i.test(value)) push(traceIds, value.toLowerCase())
        else push(requestIds, value)
      }
      scanText(typeof entry.error === 'string' ? entry.error : '')
    }
  }

  return {
    traceIds: [...traceIds],
    requestIds: [...requestIds],
    endpoints: [...endpoints],
    errorStatuses: [...errorStatuses],
    errorMessages: [...errorMessages],
  }
}

/**
 * When the trouble started, as best the case can say: the earliest evidence
 * timestamp if there is any, else the case's own creation. Deployment and alert
 * windows are anchored here rather than on `createdAt`, because a customer who
 * reports at 09:40 something they hit at 09:12 would otherwise push every real
 * candidate out of the window.
 */
export async function firstSymptomAt(workspaceId: string, row: CaseRow): Promise<string> {
  const [earliest] = await db
    .select({ createdAt: supportCaseEvidence.createdAt })
    .from(supportCaseEvidence)
    .where(and(eq(supportCaseEvidence.caseId, row.id), eq(supportCaseEvidence.workspaceId, workspaceId)))
    .orderBy(asc(supportCaseEvidence.createdAt))
    .limit(1)
  const candidates = [row.createdAt, earliest?.createdAt].filter(Boolean) as string[]
  return candidates.sort()[0] ?? row.createdAt
}

// ── the case's own service/application identity ─────────────────────────────

export interface CaseSubject {
  applicationId: string | null
  applicationName: string | null
  /** `services_deploy` row — what a deployment is actually for */
  deployServiceId: string | null
  deployServiceName: string | null
  /** `monitored_services` row — what an alert rule and the Observe screens key on */
  observeServiceId: string | null
  /** observed service names to match telemetry on */
  serviceNames: string[]
}

/** Resolve what this case is *about*, following the ids the case already carries. */
export async function caseSubject(workspaceId: string, row: CaseRow): Promise<CaseSubject> {
  const subject: CaseSubject = {
    applicationId: row.applicationId,
    applicationName: null,
    deployServiceId: null,
    deployServiceName: null,
    observeServiceId: null,
    serviceNames: [],
  }
  const names = new Set<string>()

  if (row.applicationId) {
    const [app] = await db
      .select({ name: applications.name, slug: applications.slug, serviceId: applications.serviceId })
      .from(applications)
      .where(and(eq(applications.id, row.applicationId), eq(applications.workspaceId, workspaceId)))
      .limit(1)
    if (app) {
      subject.applicationName = app.name
      subject.deployServiceId = app.serviceId
      names.add(app.slug)
      names.add(app.name)
    }
  }

  // `serviceId` on a case points at an Observe monitored service (the case form's
  // picker), which is a different table from the deploy service an application
  // provisions — resolve whichever one it turns out to be rather than guessing.
  if (row.serviceId) {
    const [observed] = await db
      .select({ name: monitoredServices.name })
      .from(monitoredServices)
      .where(and(eq(monitoredServices.id, row.serviceId), eq(monitoredServices.workspaceId, workspaceId)))
      .limit(1)
    if (observed) {
      subject.observeServiceId = row.serviceId
      names.add(observed.name)
    }
    const [deployed] = await db
      .select({ name: servicesDeploy.name })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, row.serviceId), eq(servicesDeploy.workspaceId, workspaceId)))
      .limit(1)
    if (deployed) {
      subject.deployServiceId = subject.deployServiceId ?? row.serviceId
      subject.deployServiceName = deployed.name
      names.add(deployed.name)
    }
  }

  if (subject.deployServiceId && !subject.deployServiceName) {
    const [deployed] = await db
      .select({ name: servicesDeploy.name })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, subject.deployServiceId), eq(servicesDeploy.workspaceId, workspaceId)))
      .limit(1)
    if (deployed) {
      subject.deployServiceName = deployed.name
      names.add(deployed.name)
    }
  }

  subject.serviceNames = [...names].filter(Boolean)
  return subject
}

// ── candidates ──────────────────────────────────────────────────────────────

export interface Candidate {
  targetType: LinkTargetType
  targetId: string
  title: string
  detail: string
  /** the resource's own timestamp — what the technical timeline orders on */
  at: string | null
  /** why this surfaced. Deterministic, human-readable, and never omitted. */
  signals: string[]
  /** 0..1 — a ranking aid, not a probability of causation */
  score: number
  confidence: 'high' | 'medium' | 'low'
  href: string
  /** snapshot stored on the link row when this candidate is accepted */
  data: Record<string, unknown>
}

const confidenceOf = (score: number): Candidate['confidence'] =>
  score >= 0.75 ? 'high' : score >= 0.45 ? 'medium' : 'low'

const candidate = (input: Omit<Candidate, 'confidence'>): Candidate => ({
  ...input,
  score: Math.max(0, Math.min(1, input.score)),
  confidence: confidenceOf(input.score),
})

/** Traces named by an id the case carries, plus failing traces on its service. */
async function traceCandidates(
  workspaceId: string,
  ids: ExtractedIds,
  subject: CaseSubject,
  symptomAt: string,
): Promise<Candidate[]> {
  const out: Candidate[] = []
  const seen = new Set<string>()

  for (const traceId of ids.traceIds.slice(0, 6)) {
    const trace = await getTrace(workspaceId, traceId)
    if (!trace) continue
    seen.add(traceId)
    out.push(
      candidate({
        targetType: 'trace',
        targetId: traceId,
        title: `${trace.services[0] ?? 'trace'} · ${trace.spanCount} spans`,
        detail: `${Math.round(trace.durationMs)}ms${trace.errorCount > 0 ? ` · ${trace.errorCount} errored spans` : ''}`,
        at: trace.startTime,
        // an id the customer's own browser recorded is the strongest signal there is
        signals: ['trace id found in the case evidence', ...(trace.errorCount > 0 ? ['trace contains error spans'] : [])],
        score: trace.errorCount > 0 ? 0.95 : 0.85,
        href: `/traces/${traceId}`,
        data: {
          services: trace.services,
          durationMs: trace.durationMs,
          spanCount: trace.spanCount,
          errorCount: trace.errorCount,
        },
      }),
    )
  }

  // no id to go on: failing traces on the case's service around the symptom
  if (out.length < 3 && subject.serviceNames.length > 0) {
    const anchor = new Date(symptomAt).getTime()
    for (const service of subject.serviceNames.slice(0, 3)) {
      const { items } = await searchTraces(workspaceId, {
        filters: [],
        service,
        errorsOnly: true,
        from: iso(anchor - minutes(LOG_WINDOW_MINUTES)),
        to: iso(anchor + minutes(LOG_WINDOW_MINUTES)),
        offset: 0,
        limit: 3,
      })
      for (const trace of items) {
        if (seen.has(trace.traceId)) continue
        seen.add(trace.traceId)
        out.push(
          candidate({
            targetType: 'trace',
            targetId: trace.traceId,
            title: `${trace.rootService ?? service} ${trace.rootOperation ?? ''}`.trim(),
            detail: `${Math.round(trace.durationMs)}ms · ${trace.errorCount} errored spans`,
            at: trace.startTime,
            signals: [`failing trace on ${service}`, `within ${LOG_WINDOW_MINUTES}m of the first symptom`],
            score: 0.5,
            href: `/traces/${trace.traceId}`,
            data: {
              services: trace.services,
              durationMs: trace.durationMs,
              spanCount: trace.spanCount,
              errorCount: trace.errorCount,
            },
          }),
        )
      }
    }
  }
  return out
}

/** Log lines carrying one of the case's ids, or errors on its service in-window. */
async function logCandidates(
  workspaceId: string,
  ids: ExtractedIds,
  subject: CaseSubject,
  symptomAt: string,
): Promise<Candidate[]> {
  const out: Candidate[] = []
  const anchor = new Date(symptomAt).getTime()
  const from = iso(anchor - minutes(LOG_WINDOW_MINUTES))
  const to = iso(anchor + minutes(LOG_WINDOW_MINUTES))

  const toCandidate = (hit: { id: string; source: Record<string, unknown> }, signals: string[], score: number) => {
    const doc = hit.source
    const body = String(doc.body ?? '')
    return candidate({
      targetType: 'log',
      targetId: hit.id,
      title: `${String(doc.severity ?? 'LOG')} · ${String(doc['service.name'] ?? 'unknown service')}`,
      detail: body.length > 300 ? `${body.slice(0, 299)}…` : body,
      at: typeof doc['@timestamp'] === 'string' ? doc['@timestamp'] : null,
      signals,
      score,
      href: '/logs',
      data: {
        severity: doc.severity ?? null,
        service: doc['service.name'] ?? null,
        environment: doc.environment ?? null,
        traceId: doc.trace_id ?? null,
        body: body.slice(0, 500),
      },
    })
  }

  // an exact id match is worth searching the whole store for, not just the window
  for (const id of [...ids.traceIds, ...ids.requestIds].slice(0, 6)) {
    try {
      const result = await searchLogs(workspaceId, {
        q: `"${id}"`,
        filters: [],
        sorts: [],
        from: 'now-7d',
        offset: 0,
        limit: 3,
      })
      for (const hit of result.items) out.push(toCandidate(hit, [`log line mentions ${id.slice(0, 16)}`], 0.9))
    } catch (err) {
      log.debug({ err: (err as Error).message, id }, 'log id lookup failed')
    }
  }

  if (out.length < 5) {
    for (const service of subject.serviceNames.slice(0, 3)) {
      try {
        const result = await searchLogs(workspaceId, {
          filters: [
            { field: 'service.name', op: 'eq', value: service },
            { field: 'severity', op: 'eq', value: 'ERROR' },
          ],
          sorts: [],
          from,
          to,
          offset: 0,
          limit: 3,
        })
        for (const hit of result.items) {
          out.push(
            toCandidate(hit, [`errors on ${service}`, `within ${LOG_WINDOW_MINUTES}m of the first symptom`], 0.45),
          )
        }
      } catch (err) {
        log.debug({ err: (err as Error).message, service }, 'log service lookup failed')
      }
    }
  }

  // last resort: the error text the browser saw, searched as free text
  if (out.length === 0 && ids.errorMessages.length > 0) {
    const phrase = ids.errorMessages[0]!.replace(/["\\]/g, ' ').slice(0, 120).trim()
    if (phrase) {
      try {
        const result = await searchLogs(workspaceId, {
          q: `"${phrase}"`,
          filters: [],
          sorts: [],
          from,
          to,
          offset: 0,
          limit: 3,
        })
        for (const hit of result.items) {
          out.push(toCandidate(hit, ['log body matches the error text captured in the browser'], 0.55))
        }
      } catch (err) {
        log.debug({ err: (err as Error).message }, 'log phrase lookup failed')
      }
    }
  }

  const seen = new Set<string>()
  return out.filter((item) => (seen.has(item.targetId) ? false : (seen.add(item.targetId), true)))
}

/**
 * Deployments that finished shortly *before* the first symptom, on a service the
 * case is about. The score decays with the gap: the whole claim being made is
 * "this landed just before it broke", and a deploy two hours earlier makes that
 * claim much more weakly than one four minutes earlier.
 */
async function deploymentCandidates(
  workspaceId: string,
  subject: CaseSubject,
  symptomAt: string,
): Promise<Candidate[]> {
  const anchor = new Date(symptomAt).getTime()
  const conds = [
    eq(deployments.workspaceId, workspaceId),
    gte(deployments.createdAt, iso(anchor - minutes(DEPLOY_WINDOW_MINUTES))),
    lte(deployments.createdAt, iso(anchor + minutes(5))),
  ]
  if (subject.deployServiceId) conds.push(eq(deployments.serviceId, subject.deployServiceId))

  const rows = await db
    .select({
      id: deployments.id,
      serviceId: deployments.serviceId,
      environment: deployments.environment,
      version: deployments.version,
      commitSha: deployments.commitSha,
      status: deployments.status,
      strategy: deployments.strategy,
      triggeredBy: deployments.triggeredBy,
      startedAt: deployments.startedAt,
      finishedAt: deployments.finishedAt,
      createdAt: deployments.createdAt,
      serviceName: servicesDeploy.name,
    })
    .from(deployments)
    .leftJoin(servicesDeploy, eq(servicesDeploy.id, deployments.serviceId))
    .where(and(...conds))
    .orderBy(desc(deployments.createdAt))
    .limit(10)

  return rows.map((row) => {
    const landed = new Date(row.finishedAt ?? row.startedAt ?? row.createdAt).getTime()
    const gapMinutes = Math.max(0, Math.round((anchor - landed) / 60_000))
    const signals = [
      subject.deployServiceId
        ? `same service as the case (${row.serviceName ?? 'service'})`
        : `deployed in this workspace (${row.serviceName ?? 'service'})`,
      gapMinutes === 0
        ? 'landed at the same time as the first symptom'
        : `landed ${gapMinutes}m before the first symptom`,
    ]
    if (row.status === 'failed') signals.push('the deployment itself failed')
    // decay: 1.0 at zero gap → 0 at the window edge, then weighted by how sure we
    // are it is even the right service
    const proximity = 1 - Math.min(1, gapMinutes / DEPLOY_WINDOW_MINUTES)
    const serviceWeight = subject.deployServiceId ? 1 : 0.5
    const score = Math.min(0.9, proximity * serviceWeight + (row.status === 'failed' ? 0.1 : 0))
    return candidate({
      targetType: 'deployment',
      targetId: row.id,
      title: `${row.serviceName ?? 'service'} ${row.version} → ${row.environment}`,
      detail: `${row.status}${row.commitSha ? ` · ${row.commitSha.slice(0, 8)}` : ''} · ${gapMinutes}m before the first symptom`,
      at: row.finishedAt ?? row.startedAt ?? row.createdAt,
      signals,
      score,
      href: '/deployments',
      data: {
        serviceId: row.serviceId,
        serviceName: row.serviceName ?? null,
        environment: row.environment,
        version: row.version,
        commitSha: row.commitSha,
        status: row.status,
        strategy: row.strategy,
        triggeredBy: row.triggeredBy,
        gapMinutes,
      },
    })
  })
}

/** Alerts that fired around the first symptom. */
async function alertCandidates(workspaceId: string, subject: CaseSubject, symptomAt: string): Promise<Candidate[]> {
  const anchor = new Date(symptomAt).getTime()
  const rows = await db
    .select({
      id: alerts.id,
      status: alerts.status,
      severity: alerts.severity,
      value: alerts.value,
      threshold: alerts.threshold,
      triggeredAt: alerts.triggeredAt,
      resolvedAt: alerts.resolvedAt,
      ruleName: alertRules.name,
      ruleCondition: alertRules.condition,
      ruleLabels: alertRules.labels,
    })
    .from(alerts)
    .leftJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(
      and(
        eq(alerts.workspaceId, workspaceId),
        gte(alerts.triggeredAt, iso(anchor - minutes(ALERT_WINDOW_MINUTES))),
        lte(alerts.triggeredAt, iso(anchor + minutes(ALERT_WINDOW_MINUTES))),
      ),
    )
    .orderBy(desc(alerts.triggeredAt))
    .limit(15)

  return rows.map((row) => {
    const gapMinutes = Math.round(Math.abs(anchor - new Date(row.triggeredAt).getTime()) / 60_000)
    // a `metric` alert condition names the monitored service it watches; that is
    // the same id space the case's own serviceId lives in
    const condition = (row.ruleCondition ?? {}) as { kind?: string; serviceId?: string }
    const labels = (row.ruleLabels ?? {}) as Record<string, unknown>
    const sameService =
      Boolean(subject.observeServiceId && condition.serviceId === subject.observeServiceId) ||
      subject.serviceNames.some((name) => String(labels.service ?? '') === name)
    const signals = [
      gapMinutes === 0 ? 'fired at the first symptom' : `fired ${gapMinutes}m from the first symptom`,
      ...(sameService ? ['alert rule watches the same service as the case'] : []),
      ...(row.severity === 'critical' ? ['critical severity'] : []),
    ]
    const proximity = 1 - Math.min(1, gapMinutes / ALERT_WINDOW_MINUTES)
    const score = Math.min(0.95, proximity * (sameService ? 1 : 0.6) + (row.severity === 'critical' ? 0.1 : 0))
    return candidate({
      targetType: 'alert',
      targetId: row.id,
      title: row.ruleName ?? 'alert',
      detail: `${row.severity} · ${row.status} · value ${row.value} vs threshold ${row.threshold}`,
      at: row.triggeredAt,
      signals,
      score,
      href: '/alerts',
      data: {
        ruleName: row.ruleName ?? null,
        severity: row.severity,
        status: row.status,
        value: row.value,
        threshold: row.threshold,
        triggeredAt: row.triggeredAt,
        resolvedAt: row.resolvedAt,
        gapMinutes,
      },
    })
  })
}

export interface CorrelationReport {
  firstSymptomAt: string
  subject: CaseSubject
  identifiers: ExtractedIds
  candidates: Candidate[]
  /** target keys already linked — the UI hides "Link" on these */
  linked: string[]
  /** which lookups could not run (telemetry down, ES unreachable) — never silent */
  degraded: string[]
}

export const candidateKey = (targetType: string, targetId: string) => `${targetType}:${targetId}`

/**
 * Everything the case can be correlated with, ranked. Each source is awaited
 * independently: a telemetry store that is down should cost the caller its log
 * candidates and say so, not the deployment correlation it could still compute.
 */
export async function correlateCase(workspaceId: string, row: CaseRow): Promise<CorrelationReport> {
  const [symptomAt, subject] = await Promise.all([firstSymptomAt(workspaceId, row), caseSubject(workspaceId, row)])
  const identifiers = await extractCaseIds(workspaceId, row)
  const degraded: string[] = []

  const settled = await Promise.allSettled([
    traceCandidates(workspaceId, identifiers, subject, symptomAt),
    logCandidates(workspaceId, identifiers, subject, symptomAt),
    deploymentCandidates(workspaceId, subject, symptomAt),
    alertCandidates(workspaceId, subject, symptomAt),
  ])
  const labels = ['traces', 'logs', 'deployments', 'alerts']
  const candidates: Candidate[] = []
  for (const [i, result] of settled.entries()) {
    if (result.status === 'fulfilled') candidates.push(...result.value)
    else {
      degraded.push(`${labels[i]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`)
      log.warn({ err: String(result.reason), source: labels[i], caseId: row.id }, 'correlation source failed')
    }
  }

  const existing = await db
    .select({ targetType: supportCaseLinks.targetType, targetId: supportCaseLinks.targetId })
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, row.id), eq(supportCaseLinks.workspaceId, workspaceId)))
    .limit(200)

  return {
    firstSymptomAt: symptomAt,
    subject,
    identifiers,
    candidates: candidates.sort((a, b) => b.score - a.score).slice(0, 30),
    linked: existing.map((link) => candidateKey(link.targetType, link.targetId)),
    degraded,
  }
}

// ── technical timeline ──────────────────────────────────────────────────────

export interface TechnicalTimelineEntry {
  at: string
  kind: 'case' | 'evidence' | 'log' | 'trace' | 'deployment' | 'alert' | 'commit' | 'rum_session' | 'link' | 'message'
  title: string
  detail: string
  href: string | null
  /** the link row this came from, when it is a linked resource */
  linkId?: string
  targetType?: string
  targetId?: string
  data?: Record<string, unknown>
}

/**
 * One time-ordered stream: what happened to the case, and what the linked
 * technical resources say happened around it. Linked entries are placed at the
 * *resource's* own timestamp (from the snapshot), not at the moment somebody got
 * around to linking it — otherwise a deployment that preceded the report renders
 * after it and the whole point of the view is lost.
 */
export async function technicalTimeline(workspaceId: string, row: CaseRow): Promise<{
  items: TechnicalTimelineEntry[]
  firstSymptomAt: string
}> {
  const symptomAt = await firstSymptomAt(workspaceId, row)
  const entries: TechnicalTimelineEntry[] = []

  const events = await db
    .select()
    .from(supportCaseEvents)
    .where(and(eq(supportCaseEvents.caseId, row.id), eq(supportCaseEvents.workspaceId, workspaceId)))
    .orderBy(asc(supportCaseEvents.createdAt))
    .limit(500)
  for (const event of events) {
    entries.push({
      at: event.createdAt,
      kind: 'case',
      title: event.message || event.type,
      detail: event.actorName || 'system',
      href: null,
      data: event.data as Record<string, unknown>,
    })
  }

  const evidence = await db
    .select()
    .from(supportCaseEvidence)
    .where(and(eq(supportCaseEvidence.caseId, row.id), eq(supportCaseEvidence.workspaceId, workspaceId)))
    .orderBy(asc(supportCaseEvidence.createdAt))
    .limit(50)
  for (const item of evidence) {
    const payload = item.payload as { errors?: unknown[]; network?: unknown[] }
    entries.push({
      at: item.createdAt,
      kind: 'evidence',
      title: item.summary || `${item.kind} captured`,
      detail: `${(payload.errors ?? []).length} JS errors · ${(payload.network ?? []).length} requests`,
      href: null,
      data: { evidenceId: item.id },
    })
  }

  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.caseId, row.id),
        eq(supportCaseLinks.workspaceId, workspaceId),
        inArray(supportCaseLinks.targetType, ['log', 'trace', 'deployment', 'alert', 'commit', 'rum_session']),
      ),
    )
    .orderBy(desc(supportCaseLinks.createdAt))
    .limit(200)

  for (const link of links) {
    const data = link.data as Record<string, unknown>
    const at = typeof data.at === 'string' ? data.at : link.createdAt
    entries.push({
      at,
      kind: link.targetType as TechnicalTimelineEntry['kind'],
      title: typeof data.title === 'string' ? data.title : `${link.targetType} ${link.targetId.slice(0, 12)}`,
      detail: typeof data.detail === 'string' ? data.detail : link.note,
      href: typeof data.href === 'string' ? data.href : null,
      linkId: link.id,
      targetType: link.targetType,
      targetId: link.targetId,
      data,
    })
  }

  entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  return { items: entries, firstSymptomAt: symptomAt }
}

/**
 * The linked technical resources, grouped for the case page's panels and for the
 * AI's case context. Reads the snapshot only — no telemetry round trip, so this
 * stays cheap enough to call on every case render.
 */
export async function linkedResources(workspaceId: string, caseId: string): Promise<
  Array<typeof supportCaseLinks.$inferSelect>
> {
  return db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.caseId, caseId),
        eq(supportCaseLinks.workspaceId, workspaceId),
        or(
          inArray(supportCaseLinks.targetType, [
            'log',
            'trace',
            'deployment',
            'alert',
            'application',
            'service',
            'pod',
            'dashboard',
            'commit',
            'rum_session',
          ]),
        )!,
      ),
    )
    .orderBy(desc(supportCaseLinks.createdAt))
    .limit(200)
}
