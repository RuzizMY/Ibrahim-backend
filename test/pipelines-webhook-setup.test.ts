import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { canManageHooks, explainWebhookError, publicUrlCheck } from '../src/modules/pipelines/webhook-setup.js'

/**
 * Webhook install was best-effort and silent: the provider's refusal was
 * discarded, so a push that built nothing had no explanation anywhere. These are
 * the judgements the status and install routes report instead.
 */
const refusal = (status: number, body: unknown) =>
  new AppError('git_provider_error', `github API responded ${status}`, 502, { status, body: JSON.stringify(body) })

describe('publicUrlCheck', () => {
  it('refuses an address a hosted provider cannot reach', () => {
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://10.0.131.220:3000', 'http://192.168.1.4', 'http://api.internal', 'http://[::1]:3000']) {
      const check = publicUrlCheck(url, false)
      expect(check.ok, url).toBe(false)
      expect(check.reason).toContain('PUBLIC_URL')
    }
  })

  it('accepts a public address, and 172.x outside the private block', () => {
    expect(publicUrlCheck('https://api.example.com', false)).toEqual({ ok: true, origin: 'https://api.example.com', reason: null })
    expect(publicUrlCheck('http://172.67.155.81', false).ok).toBe(true)
    expect(publicUrlCheck('http://172.20.0.5', false).ok).toBe(false)
  })

  it('does not refuse a private address when the provider is self-hosted', () => {
    expect(publicUrlCheck('http://10.0.131.220:3000', true).ok).toBe(true)
  })

  it('names a value that is not a URL', () => {
    expect(publicUrlCheck('not a url', false).ok).toBe(false)
  })
})

describe('explainWebhookError', () => {
  it('tells an unreachable address apart from a missing permission', () => {
    const unreachable = explainWebhookError(
      'github',
      refusal(422, { message: 'Validation Failed', errors: [{ message: "url is not supported because it isn't reachable over the public Internet (localhost)" }] }),
    )
    expect(unreachable).toContain('PUBLIC_URL')
    expect(explainWebhookError('github', refusal(403, { message: 'Resource not accessible by personal access token' }))).toContain('admin:repo_hook')
  })

  it('names single sign-on, an expired token and a repo the account does not administer', () => {
    expect(explainWebhookError('github', refusal(403, { message: 'Resource protected by organization SAML enforcement.' }))).toContain('single sign-on')
    expect(explainWebhookError('github', refusal(401, { message: 'Bad credentials' }))).toContain('Reconnect')
    expect(explainWebhookError('github', refusal(404, { message: 'Not Found' }))).toContain('admin')
  })

  it('keeps what the provider said, and survives a body that is not JSON', () => {
    expect(explainWebhookError('gitlab', refusal(500, { message: 'boom' }))).toContain('boom')
    const raw = new AppError('git_provider_error', 'x', 502, { status: 502, body: '<html>bad gateway</html>' })
    expect(explainWebhookError('gitlab', raw)).toContain('502')
    expect(explainWebhookError('github', new Error('getaddrinfo ENOTFOUND api.github.com'))).toContain('Could not reach github')
  })
})

describe('canManageHooks', () => {
  it('reads classic GitHub scopes and answers null where scopes are not reported', () => {
    expect(canManageHooks('github', ['repo', 'workflow'])).toBe(true)
    expect(canManageHooks('github', ['admin:repo_hook'])).toBe(true)
    expect(canManageHooks('github', ['read:user'])).toBe(false)
    expect(canManageHooks('github', [])).toBeNull() // fine-grained token
    expect(canManageHooks('gitlab', [])).toBeNull()
  })
})
