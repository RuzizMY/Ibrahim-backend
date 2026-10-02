import { afterEach, describe, expect, it, vi } from 'vitest'
import { getGitDriver } from '../src/modules/pipelines/providers.js'

/**
 * A Bitbucket API token is Basic `email:token`; an access token is Bearer.
 * The driver sent both as Bearer, so every pasted API token answered 401.
 */
describe('bitbucket driver auth', () => {
  afterEach(() => vi.unstubAllGlobals())

  const capture = (body: unknown) => {
    const calls: Array<{ url: string; authorization: string }> = []
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url: String(url), authorization: init?.headers?.authorization ?? '' })
      return new Response(JSON.stringify(body), { status: 200 })
    })
    return calls
  }

  it('sends an API token as Basic email:token', async () => {
    const calls = capture({ username: 'acme-dev' })
    const who = await getGitDriver('bitbucket', 'ATATT-secret', null, 'dev@acme.io').whoami()
    expect(who.login).toBe('acme-dev')
    expect(calls[0]!.authorization).toBe(`Basic ${Buffer.from('dev@acme.io:ATATT-secret').toString('base64')}`)
  })

  it('keeps Bearer when no username is given', async () => {
    const calls = capture({ username: 'acme-dev' })
    await getGitDriver('bitbucket', 'access-token').whoami()
    expect(calls[0]!.authorization).toBe('Bearer access-token')
  })

  it('falls back to the typed username when /user names nobody', async () => {
    capture({})
    const who = await getGitDriver('bitbucket', 't', null, 'dev@acme.io').whoami()
    expect(who.login).toBe('dev@acme.io')
  })

  it('downloads the archive from the web host', async () => {
    const calls = capture({})
    await getGitDriver('bitbucket', 't', null, 'dev@acme.io').downloadArchive('acme/web', 'main')
    expect(calls[0]!.url).toBe('https://bitbucket.org/acme/web/get/main.tar.gz')
  })
})
