import { describe, expect, it } from 'vitest'
import { containerResources } from '../src/modules/applications/scaling.js'
import { instanceResourcesSchema } from '../src/modules/applications/schemas.js'
import {
  deploymentPatchBody,
  envSecretData,
  envSecretName,
  envSecretPatch,
  newDeploymentBody,
} from '../src/modules/deployments/drivers.js'

/**
 * The kubernetes driver resolved an application's variables and wrote none of
 * them: only the identity block reached the pod, so an app deployed with
 * AUTH_SECRET set on its Environment tab started without it. They travel as a
 * Secret referenced by `envFrom`.
 */
const identity = {
  labels: { 'ibrahim.app_id': 'app-1' },
  env: { OTEL_SERVICE_NAME: 'admin', OTEL_RESOURCE_ATTRIBUTES: 'ibrahim.app_id=app-1' },
}

const container = (body: ReturnType<typeof deploymentPatchBody>) =>
  body.spec!.template.spec!.containers[0]! as unknown as Record<string, unknown>

describe('kubernetes env delivery', () => {
  it('keeps defaulted identity values out of the Secret and user values in it', () => {
    const data = envSecretData({ ...identity.env, AUTH_SECRET: 's3cret', AUTH_TRUST_HOST: 'true' }, identity)
    expect(data).toEqual({ AUTH_SECRET: 's3cret', AUTH_TRUST_HOST: 'true' })
  })

  it('references the Secret by envFrom and never inlines a user value', () => {
    const data = { AUTH_SECRET: 's3cret' }
    const patch = envSecretPatch(envSecretName('admin'), data, [], identity)
    const body = deploymentPatchBody('admin', 'r/admin:2', identity, undefined, null, patch)
    expect(container(body).envFrom).toEqual([{ secretRef: { name: 'admin-env' } }])
    expect(JSON.stringify(body)).not.toContain('s3cret')
    expect(body.spec!.template.metadata!.labels).toEqual(identity.labels)
  })

  it('preserves the envFrom entries an adopted Deployment already had, without duplicating ours', () => {
    const theirs = { configMapRef: { name: 'legacy' } }
    const patch = envSecretPatch('admin-env', { A: '1' }, [theirs, { secretRef: { name: 'admin-env' } }], identity)
    expect(patch.envFrom).toEqual([theirs, { secretRef: { name: 'admin-env' } }])
  })

  it('rolls the pods when a value changes and not when only the order does', () => {
    const hash = (data: Record<string, string>) => envSecretPatch('admin-env', data, []).hash
    expect(hash({ A: '1', B: '2' })).toBe(hash({ B: '2', A: '1' }))
    expect(hash({ A: '1', B: '2' })).not.toBe(hash({ A: '1', B: '3' }))
    const body = deploymentPatchBody('admin', 'i', undefined, undefined, null, envSecretPatch('admin-env', { A: '1' }, []))
    expect(body.spec!.template.metadata!.annotations!['ibrahim.env-hash']).toBe(hash({ A: '1' }))
  })

  it('removes an identity variable from inline env when the user set their own', () => {
    const data = envSecretData({ ...identity.env, OTEL_SERVICE_NAME: 'mine' }, identity)
    expect(data).toEqual({ OTEL_SERVICE_NAME: 'mine' })
    const body = deploymentPatchBody('admin', 'i', identity, undefined, null, envSecretPatch('admin-env', data, [], identity))
    expect(container(body).env).toEqual([
      { name: 'OTEL_RESOURCE_ATTRIBUTES', value: 'ibrahim.app_id=app-1' },
      { name: 'OTEL_SERVICE_NAME', $patch: 'delete' },
    ])
  })

  it('patches exactly as before when there is nothing to deliver', () => {
    const body = deploymentPatchBody('admin', 'i', identity)
    expect(container(body).envFrom).toBeUndefined()
    expect(body.spec!.template.metadata).toEqual({ labels: identity.labels })
  })
})

describe('instance resources on the Deployment', () => {
  const resources = containerResources({ cpuMillis: 250, memoryMb: 512, memoryLimitMb: null })

  it('renders requests in cluster quantities, and a limit only when one was set', () => {
    expect(resources).toEqual({ requests: { cpu: '250m', memory: '512Mi' } })
    expect(containerResources({ cpuMillis: 500, memoryMb: 256, memoryLimitMb: 1024 }).limits).toEqual({ memory: '1024Mi' })
  })

  it('writes them on create and on the deploy patch, and nothing at all when unset', () => {
    const created = newDeploymentBody('web', 'default', 'web', 'img:1', { resources })
    expect(created.spec?.template.spec?.containers[0]?.resources).toEqual(resources)
    const patched = deploymentPatchBody('web', 'img:2', undefined, undefined, null, null, resources)
    expect(patched.spec?.template.spec?.containers[0]?.resources).toEqual(resources)
    // absent must stay absent: a patch carrying `resources` would overwrite hand-written ones
    const bare = deploymentPatchBody('web', 'img:2')
    expect('resources' in (bare.spec?.template.spec?.containers[0] ?? {})).toBe(false)
  })

  it('refuses a limit below the request', () => {
    expect(instanceResourcesSchema.safeParse({ cpuMillis: 250, memoryMb: 512, memoryLimitMb: 256 }).success).toBe(false)
  })
})
