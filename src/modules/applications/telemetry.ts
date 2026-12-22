import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { telemetryServices } from '../../db/schema/telemetry.js'
import { normalizeEnvironment } from '../telemetry/normalize.js'
import type { DeployEnvironment } from '../deployments/schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 × PLAN_7 — the seam that makes an Application and the telemetry plane
 * the same thing rather than two products in one UI.
 *
 * An app the platform deploys must not have to be *configured* into `/logs`,
 * `/traces` and `/observe`: everything it emits already carries an identity, so
 * the deploy path stamps that identity onto the workload and every downstream
 * screen filters on it for free.
 *
 * Two carriers, because two different things collect:
 *   - resource attributes (`OTEL_RESOURCE_ATTRIBUTES`) — read by anything the app
 *     itself sends over OTLP, on every target type
 *   - pod labels (`ibrahim.io/app-id`) — read by the T5 DaemonSet's kubernetes
 *     filter for plain stdout logs, which carry no resource attributes at all
 *
 * `normalize.ts` maps both onto the same `appId` identity field, so a line
 * scraped off a pod and a span sent by the SDK land on the same application.
 */

/** Pod label carrying the application id. Mapped in `telemetry/normalize.ts`. */
export const APP_ID_LABEL = 'ibrahim.io/app-id'
/** Pod label carrying the environment slot — read as the environment facet. */
export const APP_ENV_LABEL = 'ibrahim.io/environment'
/** Pod label naming the workload. Already in `SERVICE_LABELS`, so T4 discovers it. */
export const APP_NAME_LABEL = 'app.kubernetes.io/name'

export interface AppIdentity {
  app: ApplicationRow
  environment: AppEnvironmentRow
  /** `service.name` this app reports as — the T4 discovery key and the observe link */
  serviceName: string
  /** environment as telemetry will have normalized it (`dev` → `development`) */
  telemetryEnvironment: string
  /** injected into the deploy env, lowest precedence: a user variable always wins */
  env: Record<string, string>
  /** stamped on the pod template so stdout lines correlate without an SDK */
  labels: Record<string, string>
}

/** What the app reports itself as. The slug, so a rename does not split a service. */
export const telemetryServiceName = (app: ApplicationRow): string => app.slug

/** The environment string telemetry stores, given an app environment slot. */
export const telemetryEnvironmentFor = (environment: AppEnvironmentRow): string =>
  normalizeEnvironment(environment.slot) ?? environment.slot

export function appIdentityLabels(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Record<string, string> {
  return {
    [APP_ID_LABEL]: app.id,
    [APP_ENV_LABEL]: environment.slot,
    [APP_NAME_LABEL]: telemetryServiceName(app),
  }
}

/**
 * The OTLP identity block. `OTEL_RESOURCE_ATTRIBUTES` is the standard carrier, so
 * an app using any OTel SDK — or the collector's OTLP receiver — is correlated
 * with no code change. `IBRAHIM_*` are there for apps that log by hand.
 */
export function appIdentityEnv(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Record<string, string> {
  const service = telemetryServiceName(app)
  return {
    IBRAHIM_APP_ID: app.id,
    IBRAHIM_ENVIRONMENT: environment.slot,
    OTEL_SERVICE_NAME: service,
    OTEL_RESOURCE_ATTRIBUTES: [
      `service.name=${service}`,
      `deployment.environment=${environment.slot}`,
      `ibrahim.app_id=${app.id}`,
    ].join(','),
  }
}

/** Env + labels for a deploy, or null when the service is not owned by an app. */
export async function appIdentityForService(
  serviceId: string,
  slot: DeployEnvironment,
): Promise<AppIdentity | null> {
  const [app] = await db.select().from(applications).where(eq(applications.serviceId, serviceId)).limit(1)
  if (!app || app.archivedAt) return null
  const [environment] = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.slot, slot)))
    .limit(1)
  if (!environment) return null
  return {
    app,
    environment,
    serviceName: telemetryServiceName(app),
    telemetryEnvironment: telemetryEnvironmentFor(environment),
    env: appIdentityEnv(app, environment),
    labels: appIdentityLabels(app, environment),
  }
}

export type DetectedServiceRow = typeof telemetryServices.$inferSelect

/**
 * The T4 detected-service row this app is producing, if anything has arrived yet.
 *
 * Matched on `(service.name, environment)` — the pair telemetry identifies a
 * service by — and not on the app id, because a row detected BEFORE the app was
 * adopted (a service the fleet was already shipping) is the same service and
 * should link to the same monitor rather than spawn a second one. Rows whose
 * environment is unknown still match: a workload that names no environment is
 * one workload, not one per slot.
 */
export async function detectedServiceForApp(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<DetectedServiceRow | null> {
  const name = telemetryServiceName(app)
  const wanted = telemetryEnvironmentFor(environment)
  const rows = await db
    .select()
    .from(telemetryServices)
    .where(and(eq(telemetryServices.workspaceId, app.workspaceId), eq(telemetryServices.name, name)))
    .orderBy(desc(telemetryServices.lastSeenAt))
  return rows.find((row) => row.environment === wanted) ?? rows.find((row) => row.environment === 'unknown') ?? null
}

/** Which signals this app is actually sending, per the detected row. */
export function signalsOf(row: DetectedServiceRow | null): {
  logs: boolean
  traces: boolean
  metrics: boolean
} {
  const signals = (row?.signals as Record<string, unknown>) ?? {}
  return { logs: !!signals.logs, traces: !!signals.traces, metrics: !!signals.metrics }
}
