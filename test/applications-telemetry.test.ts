import { describe, expect, it } from 'vitest'
import {
  APP_ENV_LABEL,
  APP_ID_LABEL,
  APP_NAME_LABEL,
  appIdentityEnv,
  appIdentityLabels,
  signalsOf,
  telemetryEnvironmentFor,
  telemetryServiceName,
} from '../src/modules/applications/telemetry.js'
import { sshDeployScript, IDENTITY_SCRIPT_MARKER } from '../src/modules/applications/provision.js'
import { deploymentPatchBody } from '../src/modules/deployments/drivers.js'
import { fromKubernetesMetadata, normalizeRawLog } from '../src/modules/telemetry/normalize.js'
import type { ApplicationRow, AppEnvironmentRow } from '../src/modules/applications/service.js'

/**
 * PLAN_6 × PLAN_7 — the seam that makes an Application and its telemetry one
 * thing. These are the parts that must hold with no cluster and no database: what
 * the deploy path stamps, and that the ingest path reads exactly that back.
 *
 * If these drift apart, an app deploys, emits, and its own Logs tab stays empty
 * while the lines sit unattributed in `/logs` — the failure this seam exists to
 * prevent, and one that no type checks.
 */

const APP_ID = '9f1d1cba-0f8c-4c3a-9d4e-6b0c2a1f77aa'

const app = { id: APP_ID, slug: 'checkout', name: 'Checkout' } as ApplicationRow
const production = { slot: 'production', name: 'Production' } as AppEnvironmentRow
const dev = { slot: 'dev', name: 'Development' } as AppEnvironmentRow

describe('deploy-time identity', () => {
  it('stamps the OTLP resource block every SDK already reads', () => {
    const env = appIdentityEnv(app, production)
    expect(env.OTEL_SERVICE_NAME).toBe('checkout')
    expect(env.IBRAHIM_APP_ID).toBe(APP_ID)
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe(
      `service.name=checkout,deployment.environment=production,ibrahim.app_id=${APP_ID}`,
    )
  })

  it('names the service by slug, so renaming the app does not split it in two', () => {
    expect(telemetryServiceName(app)).toBe('checkout')
    expect(telemetryServiceName({ ...app, name: 'Checkout v2' } as ApplicationRow)).toBe('checkout')
  })

  it('resolves the environment the way telemetry stores it', () => {
    expect(telemetryEnvironmentFor(production)).toBe('production')
    // `dev` is folded to `development` on ingest — a scrape filtering on the raw
    // slot would match nothing at all
    expect(telemetryEnvironmentFor(dev)).toBe('development')
  })

  it('puts the identity on the pod template, which is all a stdout line carries', () => {
    expect(appIdentityLabels(app, production)).toEqual({
      [APP_ID_LABEL]: APP_ID,
      [APP_ENV_LABEL]: 'production',
      [APP_NAME_LABEL]: 'checkout',
    })
  })

  it('sends the identity with the image in one kubernetes patch', () => {
    const identity = { labels: appIdentityLabels(app, production), env: appIdentityEnv(app, production) }
    const body = deploymentPatchBody('checkout', 'registry/checkout:abc123', identity)
    expect(body.spec?.template.metadata?.labels?.[APP_ID_LABEL]).toBe(APP_ID)
    const container = body.spec?.template.spec?.containers[0]
    expect(container?.image).toBe('registry/checkout:abc123')
    expect(container?.env?.find((e) => e.name === 'OTEL_RESOURCE_ATTRIBUTES')?.value).toContain(
      `ibrahim.app_id=${APP_ID}`,
    )
  })

  it('leaves a service no application owns exactly as it was', () => {
    const body = deploymentPatchBody('checkout', 'registry/checkout:abc123')
    expect(body.spec?.template.metadata).toBeUndefined()
    expect(body.spec?.template.spec?.containers[0]?.env).toBeUndefined()
  })

  it('forwards the identity into the container on the ssh/docker path', () => {
    const script = sshDeployScript('checkout', 'registry.example.com/ws/checkout', 3000)
    expect(script).toContain(IDENTITY_SCRIPT_MARKER)
    expect(script).toContain('-e OTEL_RESOURCE_ATTRIBUTES="$OTEL_RESOURCE_ATTRIBUTES"')
    expect(script).toContain('--label ibrahim.app-id="$IBRAHIM_APP_ID"')
    // still the same pull-and-restart it always was
    expect(script).toContain('docker rm -f checkout || true')
  })
})

describe('ingest reads back what the deploy stamped', () => {
  const ctx = { workspaceId: 'ws-1', nodeId: 'node-1', receivedAt: Date.parse('2026-08-20T09:00:00.000Z') }

  it('binds a pod log line to its application through the label', () => {
    const kube = fromKubernetesMetadata({
      namespace_name: 'default',
      pod_name: 'checkout-7d9',
      container_name: 'checkout',
      labels: {
        [APP_ID_LABEL]: APP_ID,
        [APP_ENV_LABEL]: 'production',
        [APP_NAME_LABEL]: 'checkout',
      },
    })
    expect(kube?.identity.appId).toBe(APP_ID)
    expect(kube?.serviceName).toBe('checkout')
    expect(kube?.environment).toBe('production')
  })

  it('ignores a label that is not an application id — correlation, not authorization', () => {
    const kube = fromKubernetesMetadata({ labels: { [APP_ID_LABEL]: 'not-a-uuid' } })
    expect(kube?.identity.appId).toBeUndefined()
  })

  it('carries the resource attribute through a plain log record', () => {
    const doc = normalizeRawLog({ body: 'listening on 3000', 'ibrahim.app_id': APP_ID }, ctx)
    expect(doc.appId).toBe(APP_ID)
  })
})

describe('detected signals', () => {
  it('reads the signals a detected row reports, and treats a missing row as none', () => {
    expect(signalsOf({ signals: { logs: 'x', traces: 'x' } } as never)).toEqual({
      logs: true,
      traces: true,
      metrics: false,
    })
    expect(signalsOf(null)).toEqual({ logs: false, traces: false, metrics: false })
  })
})
