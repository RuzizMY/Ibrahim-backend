import { describe, expect, it } from 'vitest'
import { scriptPort } from '../src/modules/applications/detect.js'
import { deploymentPatchBody, newDeploymentBody, portMoveFor } from '../src/modules/deployments/drivers.js'

/**
 * An app whose start script pins its own port (`next start -p 3004`) never
 * answers a probe aimed at the framework default — the rollout times out with
 * the process healthy. Detection reads the flag; a deploy moves an existing
 * workload when the configured port changes.
 */
describe('scriptPort', () => {
  it('reads the flag spellings a start script uses', () => {
    expect(scriptPort('next start -p 3004')).toBe(3004)
    expect(scriptPort('vite preview --port 8080 --host')).toBe(8080)
    expect(scriptPort('serve --port=5001')).toBe(5001)
    expect(scriptPort('PORT=4000 node server.js')).toBe(4000)
  })

  it('answers null when nothing is pinned', () => {
    expect(scriptPort('next start')).toBeNull()
    expect(scriptPort('next start -p $PORT')).toBeNull()
    expect(scriptPort('node server.js --profile 3004')).toBeNull()
    expect(scriptPort(undefined)).toBeNull()
  })
})

describe('portMoveFor', () => {
  const created = () => newDeploymentBody('web', 'default', 'web', 'r/web:1', { port: 3000 })

  it('moves a workload we created when the port changed', () => {
    expect(portMoveFor(created(), 'web', 3004)).toEqual({ from: 3000, to: 3004 })
  })

  it('leaves an unchanged port, an adopted Deployment and a custom probe alone', () => {
    expect(portMoveFor(created(), 'web', 3000)).toBeNull()
    expect(portMoveFor(created(), 'web', undefined)).toBeNull()

    const adopted = created()
    adopted.metadata!.labels = {}
    expect(portMoveFor(adopted, 'web', 3004)).toBeNull()

    const custom = created()
    custom.spec!.template.spec!.containers[0]!.readinessProbe = { httpGet: { path: '/healthz', port: 3000 } }
    expect(portMoveFor(custom, 'web', 3004)).toBeNull()
  })

  it('patches the probe and replaces the named port instead of adding a second `http`', () => {
    const body = deploymentPatchBody('web', 'r/web:2', undefined, undefined, { from: 3000, to: 3004 })
    const container = body.spec!.template.spec!.containers[0]! as unknown as Record<string, unknown>
    expect(container.readinessProbe).toEqual({ tcpSocket: { port: 3004 } })
    expect(container.ports).toEqual([
      { containerPort: 3000, $patch: 'delete' },
      { containerPort: 3004, name: 'http' },
    ])
    // no move → the patch is exactly what it was
    const plain = deploymentPatchBody('web', 'r/web:2').spec!.template.spec!.containers[0]! as unknown as Record<string, unknown>
    expect(plain.ports).toBeUndefined()
    expect(plain.readinessProbe).toBeUndefined()
  })
})
