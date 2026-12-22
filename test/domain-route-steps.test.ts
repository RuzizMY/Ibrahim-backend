import { describe, expect, it } from 'vitest'
import { routeSteps, type AppRoute, type DnsCheck, type RouteFacts } from '../src/modules/applications/domains.js'

/**
 * DNS → Ingress → Service → App, one verdict per hop.
 *
 * What must hold: a hop is judged on its own facts (a broken hop is NAMED, the
 * ones around it keep their own answer), and a hop that could not be read is
 * `unknown`, never `fail` — "forbidden" must not send anybody to fix what works.
 */

const route: AppRoute = { host: 'api.example.com', pathPrefix: '/service-a', stripPrefix: true }
const dnsOk: DnsCheck = { ok: true, message: 'CNAME points here', observed: [] }
const dnsBad: DnsCheck = { ok: false, message: 'No DNS record found yet', observed: [] }
const healthy: RouteFacts = {
  ingress: { name: 'svc-a-path-1234abcd', found: true, routesHost: true },
  service: { name: 'svc-a', found: true, readyEndpoints: 2 },
  workload: { name: 'svc-a', found: true, ready: 2, desired: 2 },
}
const states = (steps: ReturnType<typeof routeSteps>) => Object.fromEntries(steps.map((s) => [s.name, s.state]))

describe('routeSteps', () => {
  it('all four hops, in the order a request meets them', () => {
    const steps = routeSteps(route, dnsOk, healthy, null)
    expect(steps.map((s) => s.name)).toEqual(['dns', 'ingress', 'service', 'app'])
    expect(states(steps)).toEqual({ dns: 'ok', ingress: 'ok', service: 'ok', app: 'ok' })
    expect(steps[1]!.message).toContain('api.example.com/service-a')
  })

  it('DNS not there yet says nothing about the cluster: the other hops keep their own answer', () => {
    expect(states(routeSteps(route, dnsBad, healthy, null))).toEqual({ dns: 'fail', ingress: 'ok', service: 'ok', app: 'ok' })
  })

  it('names the Ingress when it is missing, has no rule for the host, or could not be written', () => {
    const missing = routeSteps(route, dnsOk, { ...healthy, ingress: { name: 'x', found: false, routesHost: false } }, null)
    expect(states(missing)).toEqual({ dns: 'ok', ingress: 'fail', service: 'ok', app: 'ok' })
    const noRule = routeSteps(route, dnsOk, { ...healthy, ingress: { name: 'x', found: true, routesHost: false } }, null)
    expect(noRule[1]).toMatchObject({ state: 'fail', message: expect.stringContaining('no rule for api.example.com') })
    const refused = routeSteps(route, dnsOk, healthy, 'ingresses is forbidden')
    expect(refused[1]).toMatchObject({ state: 'fail', message: expect.stringContaining('ingresses is forbidden') })
  })

  it('names the Service when nothing ready is behind it, though the Deployment exists', () => {
    const steps = routeSteps(route, dnsOk, { ...healthy, service: { name: 'svc-a', found: true, readyEndpoints: 0 } }, null)
    expect(states(steps)).toEqual({ dns: 'ok', ingress: 'ok', service: 'fail', app: 'ok' })
  })

  it('names the App when no pod is ready, and tells scaled-to-zero from crashing', () => {
    const crashing = routeSteps(route, dnsOk, { ...healthy, workload: { name: 'svc-a', found: true, ready: 0, desired: 3 } }, null)
    expect(crashing[3]).toMatchObject({ state: 'fail', message: expect.stringContaining('None of 3 pods are ready') })
    const zero = routeSteps(route, dnsOk, { ...healthy, workload: { name: 'svc-a', found: true, ready: 0, desired: 0 } }, null)
    expect(zero[3]).toMatchObject({ state: 'fail', message: expect.stringContaining('scaled to zero') })
    const gone = routeSteps(route, dnsOk, { ...healthy, workload: { name: 'svc-a', found: false, ready: 0, desired: 0 } }, null)
    expect(gone[3]).toMatchObject({ state: 'fail', message: expect.stringContaining('does not exist') })
  })

  it('a hop that could not be read is unknown, with the reason — never a failure', () => {
    const steps = routeSteps(route, dnsOk, { ingress: null, service: null, workload: null, unreadable: 'forbidden' }, null)
    expect(states(steps)).toEqual({ dns: 'ok', ingress: 'unknown', service: 'unknown', app: 'unknown' })
    expect(steps[1]!.message).toContain('forbidden')
    // the Service was read but its endpoints were not
    const partial = routeSteps(route, dnsOk, { ...healthy, service: { name: 'svc-a', found: true, readyEndpoints: null } }, null)
    expect(partial[2]!.state).toBe('unknown')
  })
})
