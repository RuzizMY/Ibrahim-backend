import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'

const assume = vi.hoisted(() => vi.fn())
vi.mock('../src/modules/cloud-accounts/aws-deep.js', async (orig) => ({
  ...(await orig<typeof import('../src/modules/cloud-accounts/aws-deep.js')>()),
  resolveAwsCreds: (...args: unknown[]) => assume(...args),
}))

import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { cloudAccounts } from '../src/db/schema/cloud-accounts.js'
import { ASSUME_ATTEMPTS } from '../src/modules/connect/aws.js'
import { closeCloudflareRedis } from '../src/modules/cloudflare/client.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CONNECT_APPS.md §4.7 — "Connect AWS": a CloudFormation read-only role, an
 * external id minted per connection, the role ARN reported by the stack (one-time
 * token) or pasted, and nothing stored until the role was actually assumed.
 * Postgres + Redis required; STS is faked by mocking `resolveAwsCreds`.
 */

const run = Date.now()
const AWS_ACCOUNT = String(run).padStart(12, '7').slice(-12)
const ROLE = `arn:aws:iam::${AWS_ACCOUNT}:role/ibrahim-read-ReadRole-ABC`

let app: FastifyInstance
interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
const saved = {
  principal: config.AWS_CONNECT_PRINCIPAL_ARN,
  template: config.AWS_CONNECT_TEMPLATE_URL,
  publicUrl: config.PUBLIC_URL,
  delay: ASSUME_ATTEMPTS.delayMs,
}

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
}

const start = (actor = owner, payload: Record<string, unknown> = { name: 'Prod AWS', region: 'eu-west-1' }) =>
  app.inject(as(actor, { method: 'POST', url: '/api/v1/connect/aws/start', payload }))
const callback = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/v1/connect/aws/callback', payload })
const pending = (id: string, actor = owner) => app.inject(as(actor, { method: 'GET', url: `/api/v1/connect/aws/pending/${id}` }))
const rows = () => db.select().from(cloudAccounts).where(eq(cloudAccounts.workspaceId, owner.workspaceId))

beforeAll(async () => {
  config.AWS_CONNECT_PRINCIPAL_ARN = 'arn:aws:iam::111122223333:role/ibrahim-platform'
  config.AWS_CONNECT_TEMPLATE_URL = 'https://ibrahim-templates.s3.amazonaws.com/read.json'
  config.PUBLIC_URL = 'https://ibrahim.example.com'
  ASSUME_ATTEMPTS.delayMs = 1
  app = await buildApp()
  await app.ready()
  owner = await register('aws-owner')
})

beforeEach(() => {
  assume.mockReset()
  assume.mockResolvedValue({ accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't' })
})

afterAll(async () => {
  config.AWS_CONNECT_PRINCIPAL_ARN = saved.principal
  config.AWS_CONNECT_TEMPLATE_URL = saved.template
  config.PUBLIC_URL = saved.publicUrl
  ASSUME_ATTEMPTS.delayMs = saved.delay
  await db.delete(cloudAccounts).where(eq(cloudAccounts.workspaceId, owner.workspaceId)).catch(() => {})
  await app.close()
  await closeQueues()
  await closeDb()
  closeCloudflareRedis()
})

describe('connect aws', () => {
  let accountId: string

  it('is off without a principal to trust', async () => {
    config.AWS_CONNECT_PRINCIPAL_ARN = ''
    const prev = config.AWS_PROVISIONING_PRINCIPAL_ARN
    config.AWS_PROVISIONING_PRINCIPAL_ARN = ''
    try {
      expect((await app.inject(as(owner, { method: 'GET', url: '/api/v1/connect/aws' }))).json().configured).toBe(false)
      const res = await start()
      expect(res.statusCode).toBe(409)
      expect(res.json().error.code).toBe('connect_not_configured')
    } finally {
      config.AWS_CONNECT_PRINCIPAL_ARN = 'arn:aws:iam::111122223333:role/ibrahim-platform'
      config.AWS_PROVISIONING_PRINCIPAL_ARN = prev
    }
  })

  it('serves a read-only template with the callback behind a condition', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/connect/aws/template' }))
    expect(res.statusCode).toBe(200)
    const t = JSON.parse(res.body)
    expect(t.Parameters.ExternalId.NoEcho).toBe(true)
    expect(t.Resources.ReportRole.Condition).toBe('HasCallback')
    const actions: string[] = t.Resources.ReadRole.Properties.Policies[0].PolicyDocument.Statement.flatMap((s: { Action: string[] }) => s.Action)
    // nothing that writes, deletes, runs or reads a secret
    for (const a of actions) expect(a).toMatch(/:(Describe|List|Get|View)/)
    expect(actions).not.toContain('ec2:RunInstances')
    expect(t.Resources.ReadRole.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['sts:ExternalId']).toEqual({ Ref: 'ExternalId' })
  })

  it('starts with a quick-create link carrying the external id and a one-time token', async () => {
    const res = await start()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.state).toBe('waiting')
    expect(body.stackName).toMatch(/^ibrahim-read-[0-9a-f]{8}$/)
    expect(body.parameters.ExternalId).toMatch(/^ibr-[0-9a-f]{32}$/)
    expect(body.parameters.CallbackUrl).toBe('https://ibrahim.example.com/api/v1/connect/aws/callback')
    expect(body.parameters.ConnectToken.length).toBeGreaterThan(20)
    const url = new URL(body.quickCreateUrl)
    expect(url.hostname).toBe('eu-west-1.console.aws.amazon.com')
    expect(url.hash).toContain('param_ExternalId=' + body.parameters.ExternalId)
    expect((await start(owner, { name: 'x', region: 'not a region' })).statusCode).toBe(400)
  })

  it('a wrong token is refused and stores nothing', async () => {
    const res = await callback({ token: 'x'.repeat(32), roleArn: ROLE })
    expect(res.statusCode).toBe(404)
    expect(assume).not.toHaveBeenCalled()
    expect((await rows()).length).toBe(0)
  })

  it('the stack reports the role: assumed with our external id, then the account is created', async () => {
    const s = (await start()).json()
    const res = await callback({ token: s.parameters.ConnectToken, roleArn: ROLE })
    expect(res.statusCode, res.body).toBe(200)
    expect(assume).toHaveBeenCalledWith({ region: 'eu-west-1', roleArn: ROLE, externalId: s.parameters.ExternalId }, {}, 'eu-west-1')
    const p = (await pending(s.id)).json()
    expect(p).toMatchObject({ state: 'connected', awsAccountId: AWS_ACCOUNT })
    accountId = p.accountId
    const [row] = await rows()
    expect(row).toMatchObject({ id: accountId, provider: 'aws', name: 'Prod AWS', status: 'connected' })
    expect(row!.config).toEqual({ region: 'eu-west-1', roleArn: ROLE, externalId: s.parameters.ExternalId, awsAccountId: AWS_ACCOUNT, connectedVia: 'cloudformation' })
    // a second report of the same stack is harmless
    expect((await callback({ token: s.parameters.ConnectToken, roleArn: ROLE })).statusCode).toBe(200)
    expect((await rows()).length).toBe(1)
  })

  it('a role that will not be assumed is refused after retries, and the screen says why', async () => {
    assume.mockRejectedValue(new Error('AccessDenied'))
    const s = (await start()).json()
    const res = await callback({ token: s.parameters.ConnectToken, roleArn: ROLE.replace('ABC', 'XYZ') })
    expect(res.statusCode).toBe(424)
    expect(res.json().error.code).toBe('aws_role_not_assumable')
    expect(assume).toHaveBeenCalledTimes(ASSUME_ATTEMPTS.count)
    const p = (await pending(s.id)).json()
    expect(p.state).toBe('failed')
    expect(p.error).toContain('AccessDenied')
    expect((await rows()).length).toBe(1)
  })

  it('pasting the ARN reconnects the same AWS account instead of adding another', async () => {
    const s = (await start(owner, { name: 'Other name', region: 'us-east-1' })).json()
    const other = await register('aws-stranger')
    const paste = (actor: Actor, roleArn: string) =>
      app.inject(as(actor, { method: 'POST', url: `/api/v1/connect/aws/pending/${s.id}/role`, payload: { roleArn } }))
    expect((await paste(other, ROLE)).statusCode).toBe(404)
    expect((await pending(s.id, other)).statusCode).toBe(404)
    expect((await paste(owner, 'arn:aws:iam::12:user/x')).json().error.code).toBe('invalid_role_arn')

    const newRole = ROLE.replace('ABC', 'NEW')
    const res = await paste(owner, newRole)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ state: 'connected', accountId })
    const all = await rows()
    expect(all.length).toBe(1)
    // new role + external id; the region chosen earlier stays
    expect(all[0]!.config).toMatchObject({ roleArn: newRole, externalId: s.parameters.ExternalId, region: 'eu-west-1' })
  })

  it('a connected account keeps its role: only the region may be edited, and there is no key to reveal', async () => {
    const patch = (payload: Record<string, unknown>) => app.inject(as(owner, { method: 'PATCH', url: `/api/v1/cloud-accounts/${accountId}`, payload }))
    expect((await patch({ config: { region: 'eu-central-1' } })).statusCode).toBe(200)
    expect((await patch({ config: { roleArn: 'arn:aws:iam::123456789012:role/mine' } })).json().error.code).toBe('account_connected')
    expect((await patch({ secrets: { accessKeyId: 'AKIA', secretAccessKey: 's' } })).json().error.code).toBe('account_connected')
    const reveal = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${accountId}/reveal`, payload: {} }))
    expect(reveal.statusCode).toBeGreaterThanOrEqual(400)
    const forged = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        headers: { 'idempotency-key': `forge-${run}` },
        payload: { name: 'forged', provider: 'aws', config: { region: 'us-east-1', roleArn: ROLE, connectedVia: 'cloudformation' } },
      }),
    )
    expect(forged.json().error.code).toBe('invalid_config')
  })

  it('a read-only account is never offered for creating servers', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud-servers/accounts' }))
    if (res.statusCode === 200) expect(JSON.stringify(res.json())).not.toContain(accountId)
    const role = await app.inject(
      as(owner, { method: 'PUT', url: `/api/v1/cloud-servers/aws/accounts/${accountId}/role`, payload: { roleArn: ROLE } }),
    )
    expect(role.statusCode).toBeGreaterThanOrEqual(400)
  })

  it('a private PUBLIC_URL gets no callback: the person pastes the ARN', async () => {
    config.PUBLIC_URL = 'http://localhost:3000'
    try {
      const body = (await start()).json()
      expect(body.parameters.CallbackUrl).toBe('')
      expect(body.parameters.ConnectToken).toBe('')
      expect(new URL(body.quickCreateUrl).hash).not.toContain('param_CallbackUrl')
    } finally {
      config.PUBLIC_URL = 'https://ibrahim.example.com'
    }
  })
})
