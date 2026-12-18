import { createHmac, createPrivateKey, sign, timingSafeEqual } from 'node:crypto'
import { config } from '../../config.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError, errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { getGitDriver, type GitProviderDriver } from './providers.js'

/**
 * docs/CONNECT_APPS.md §3 — the deployment's GitHub App.
 *
 * ONE App per Ibrahim deployment: its callback, setup and webhook URLs point at
 * this API, and its private key lives here. Every workspace connects by
 * INSTALLING it on a GitHub account; a connection stores the installation id and
 * no token — each call mints a one-hour installation token from the private key.
 *
 * Where the App comes from:
 *   - env (`GITHUB_APP_*`) — the operator registered it (hosted edition), or
 *   - the vault (`platform` owner) — an owner created it from /settings with
 *     GitHub's manifest flow (`GITHUB_APP_SELF_SETUP`, self-hosted).
 * Env wins, and turns the in-product setup off.
 *
 * github.com only: an App lives on one GitHub instance, and GHES keeps using a
 * token connection with its own baseUrl.
 */

const NIL_ID = '00000000-0000-0000-0000-000000000000'
const VAULT_KEY = 'github_app'

export interface GithubAppRegistration {
  appId: string
  slug: string
  /** PEM, PKCS#1 as GitHub hands it out (PKCS#8 also accepted) */
  privateKey: string
  webhookSecret: string
  /** request-OAuth-on-install: how we learn WHO installed it. Null = cannot verify. */
  clientId: string | null
  clientSecret: string | null
  name: string | null
  htmlUrl: string | null
  /** the GitHub account that owns the App */
  owner: string | null
  source: 'env' | 'vault'
  createdAt: string | null
}

const API = () => config.GITHUB_API_BASE.replace(/\/$/, '')
const WEB = () => config.GITHUB_WEB_BASE.replace(/\/$/, '')

export const githubAppWebhookUrl = (): string => `${config.PUBLIC_URL}/api/v1/hooks/github-app`
export const githubAppManifestCallbackUrl = (): string => `${config.PUBLIC_URL}/api/v1/git/github-app/manifest/callback`
export const githubAppSetupUrl = (): string => `${config.PUBLIC_URL}/api/v1/git/github-app/setup`

// ---- registration -----------------------------------------------------------

let cached: { reg: GithubAppRegistration | null; at: number } | null = null
const REG_TTL_MS = 30_000

function fromEnv(): GithubAppRegistration | null {
  const { GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_WEBHOOK_SECRET } = config
  if (!GITHUB_APP_ID || !GITHUB_APP_SLUG || !GITHUB_APP_PRIVATE_KEY || !GITHUB_APP_WEBHOOK_SECRET) return null
  return {
    appId: GITHUB_APP_ID,
    slug: GITHUB_APP_SLUG,
    // single-line env files carry the PEM with literal \n
    privateKey: GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'),
    webhookSecret: GITHUB_APP_WEBHOOK_SECRET,
    clientId: config.GITHUB_APP_CLIENT_ID ?? null,
    clientSecret: config.GITHUB_APP_CLIENT_SECRET ?? null,
    name: null,
    htmlUrl: `${WEB()}/apps/${GITHUB_APP_SLUG}`,
    owner: null,
    source: 'env',
    createdAt: null,
  }
}

/** The App this deployment uses, or null. Cached briefly; `fresh` skips the cache. */
export async function loadGithubApp(fresh = false): Promise<GithubAppRegistration | null> {
  if (!fresh && cached && Date.now() - cached.at < REG_TTL_MS) return cached.reg
  let reg = fromEnv()
  if (!reg) {
    const raw = await vault.get('platform', NIL_ID, VAULT_KEY)
    if (raw) {
      try {
        reg = { ...(JSON.parse(raw) as Omit<GithubAppRegistration, 'source'>), source: 'vault' }
      } catch {
        reg = null
      }
    }
  }
  cached = { reg, at: Date.now() }
  return reg
}

export async function requireGithubApp(): Promise<GithubAppRegistration> {
  const reg = await loadGithubApp()
  if (!reg) {
    throw errors.badRequest('github_app_not_configured', 'No GitHub App is set up on this server. An owner can create one in Settings → Integrations → Git.')
  }
  return reg
}

/** Whether an owner may create (or remove) the App from the product. */
export const githubAppSelfSetup = (): boolean => config.GITHUB_APP_SELF_SETUP && !fromEnv()

export async function saveGithubApp(reg: Omit<GithubAppRegistration, 'source'>): Promise<void> {
  await vault.put(NIL_ID, 'platform', NIL_ID, VAULT_KEY, JSON.stringify(reg))
  cached = null
  tokens.clear()
}

export async function removeGithubApp(): Promise<void> {
  await vault.remove('platform', NIL_ID, VAULT_KEY)
  cached = null
  tokens.clear()
}

// ---- calls ------------------------------------------------------------------

const ghFetch = (url: string, init: RequestInit = {}): Promise<Response> =>
  breakerFetch(`git:${hostOf(url)}`, url, init, 30_000, { failureThreshold: 5, cooldownMs: 30_000 })

const ghHeaders = (auth: string): Record<string, string> => ({
  authorization: auth,
  accept: 'application/vnd.github+json',
  'user-agent': 'ibrahim-service',
  'x-github-api-version': '2022-11-28',
})

async function readJson(res: Response): Promise<Record<string, any>> {
  const text = await res.text()
  try {
    return JSON.parse(text) as Record<string, any>
  } catch {
    return { message: text.slice(0, 200) }
  }
}

function githubError(code: string, what: string, res: Response, body: Record<string, any>): AppError {
  const said = typeof body.message === 'string' ? `: ${body.message.slice(0, 200)}` : ''
  return new AppError(code, `GitHub refused ${what} (${res.status}${said})`, res.status >= 400 && res.status < 500 ? 424 : 502, {
    status: res.status,
  })
}

const b64url = (input: Buffer | string): string => Buffer.from(input).toString('base64url')

/**
 * The App's own JWT (RS256, ≤10 min). Backdated 60s for clock drift, as GitHub
 * recommends; signed with node:crypto because the key is PKCS#1, which jose's
 * PEM importers do not take.
 */
export function githubAppJwt(reg: Pick<GithubAppRegistration, 'appId' | 'privateKey'>, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: reg.appId }))
  const key = createPrivateKey(reg.privateKey)
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key)
  return `${header}.${payload}.${b64url(signature)}`
}

export interface InstallationInfo {
  id: number
  account: string
  accountType: string
  /** 'all' | 'selected' */
  repositorySelection: string
  permissions: Record<string, string>
  suspended: boolean
  htmlUrl: string
}

export async function getInstallation(reg: GithubAppRegistration, installationId: number): Promise<InstallationInfo> {
  const res = await ghFetch(`${API()}/app/installations/${installationId}`, {
    headers: ghHeaders(`Bearer ${githubAppJwt(reg)}`),
  })
  const body = await readJson(res)
  if (!res.ok) throw githubError('github_app_installation_error', 'the installation lookup', res, body)
  return {
    id: Number(body.id),
    account: String(body.account?.login ?? 'unknown'),
    accountType: String(body.account?.type ?? ''),
    repositorySelection: String(body.repository_selection ?? 'selected'),
    permissions: (body.permissions ?? {}) as Record<string, string>,
    suspended: Boolean(body.suspended_at),
    htmlUrl: String(body.html_url ?? ''),
  }
}

// installation tokens live an hour; reuse one until it has five minutes left
const tokens = new Map<number, { token: string; expiresAt: number }>()
const TOKEN_MARGIN_MS = 5 * 60_000

export async function installationToken(installationId: number, now = Date.now()): Promise<string> {
  const hit = tokens.get(installationId)
  if (hit && hit.expiresAt - now > TOKEN_MARGIN_MS) return hit.token
  const reg = await requireGithubApp()
  const res = await ghFetch(`${API()}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: ghHeaders(`Bearer ${githubAppJwt(reg)}`),
  })
  const body = await readJson(res)
  if (!res.ok) {
    tokens.delete(installationId)
    if (res.status === 404 || res.status === 403) {
      throw new AppError(
        'github_app_installation_gone',
        'The GitHub App was uninstalled or suspended on this account. Install it again from Settings → Integrations → Git.',
        424,
        { status: res.status },
      )
    }
    throw githubError('github_app_token_error', 'an installation token', res, body)
  }
  const expiresAt = Date.parse(String(body.expires_at)) || now + 60 * 60_000
  tokens.set(installationId, { token: String(body.token), expiresAt })
  return String(body.token)
}

/** test hook */
export function resetGithubAppCaches(): void {
  cached = null
  tokens.clear()
}

// ---- manifest (in-product setup) ---------------------------------------------

/** GitHub caps an App name at 34 characters and requires it unique across GitHub. */
export function githubAppName(publicUrl: string): string {
  let host = 'server'
  try {
    host = new URL(publicUrl).hostname
  } catch {
    /* keep the fallback */
  }
  return `Ibrahim ${host}`.slice(0, 34)
}

export function buildGithubAppManifest(opts: { publicUrl: string; webUrl: string; public: boolean }): Record<string, unknown> {
  return {
    name: githubAppName(opts.publicUrl),
    url: opts.webUrl,
    description: 'Ibrahim builds and deploys your repositories, and writes build summaries on pull requests.',
    hook_attributes: { url: githubAppWebhookUrl(), active: true },
    redirect_url: githubAppManifestCallbackUrl(),
    // with request_oauth_on_install GitHub sends the installer to a callback URL
    // (with a `code`) instead of setup_url — that code is how we verify who did it
    callback_urls: [githubAppSetupUrl()],
    setup_url: githubAppSetupUrl(),
    setup_on_update: true,
    request_oauth_on_install: true,
    public: opts.public,
    // exactly what the GitHub driver uses: clone/archive/files/diff, PR comments, commit statuses
    default_permissions: { contents: 'read', metadata: 'read', pull_requests: 'write', statuses: 'write' },
    default_events: ['push', 'pull_request', 'create'],
  }
}

/** Where the browser POSTs the manifest form — a user account or an organization. */
export function githubAppManifestAction(org: string | null, state: string): string {
  const path = org ? `/organizations/${encodeURIComponent(org)}/settings/apps/new` : '/settings/apps/new'
  return `${WEB()}${path}?state=${encodeURIComponent(state)}`
}

/** Step 3 of the manifest flow: the one-hour code → the App's id, key and secrets. */
export async function convertGithubAppManifest(code: string): Promise<Omit<GithubAppRegistration, 'source'>> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) throw errors.badRequest('invalid_code', 'Malformed manifest code')
  const res = await ghFetch(`${API()}/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'ibrahim-service' },
  })
  const body = await readJson(res)
  if (!res.ok) throw githubError('github_app_manifest_error', 'the App creation', res, body)
  if (!body.id || !body.slug || !body.pem || !body.webhook_secret) {
    throw errors.badRequest('github_app_manifest_error', 'GitHub answered without the App credentials')
  }
  return {
    appId: String(body.id),
    slug: String(body.slug),
    privateKey: String(body.pem),
    webhookSecret: String(body.webhook_secret),
    clientId: body.client_id ? String(body.client_id) : null,
    clientSecret: body.client_secret ? String(body.client_secret) : null,
    name: body.name ? String(body.name) : null,
    htmlUrl: body.html_url ? String(body.html_url) : null,
    owner: body.owner?.login ? String(body.owner.login) : null,
    createdAt: new Date().toISOString(),
  }
}

// ---- who installed it ---------------------------------------------------------

/**
 * The setup redirect carries an `installation_id` in the query string, which
 * anyone can type. It is accepted only when GitHub confirms that the person who
 * came back can see that installation: the `code` from request-OAuth-on-install
 * is exchanged for a user token and `/user/installations` must list the id.
 * Without this, a stranger could attach somebody else's installation (and their
 * repositories) to their own workspace.
 */
export async function installerCanSee(reg: GithubAppRegistration, code: string, installationId: number): Promise<boolean> {
  if (!reg.clientId || !reg.clientSecret) {
    throw errors.badRequest(
      'github_app_cannot_verify',
      'This GitHub App has no client id/secret configured, so the installer cannot be verified. Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.',
    )
  }
  const res = await ghFetch(`${WEB()}/login/oauth/access_token`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'ibrahim-service' },
    body: JSON.stringify({ client_id: reg.clientId, client_secret: reg.clientSecret, code }),
  })
  const body = await readJson(res)
  const userToken = typeof body.access_token === 'string' ? body.access_token : null
  if (!res.ok || !userToken) return false
  for (let page = 1; page <= 5; page++) {
    const r = await ghFetch(`${API()}/user/installations?per_page=100&page=${page}`, { headers: ghHeaders(`Bearer ${userToken}`) })
    const list = await readJson(r)
    if (!r.ok) return false
    const items = (list.installations ?? []) as Array<{ id?: number }>
    if (items.some((i) => Number(i.id) === installationId)) return true
    if (items.length < 100) return false
  }
  return false
}

// ---- webhooks -----------------------------------------------------------------

export function verifyGithubAppSignature(rawBody: Buffer, secret: string, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'))
  const got = Buffer.from(header)
  return got.length === expected.length && timingSafeEqual(got, expected)
}

// ---- the driver ---------------------------------------------------------------

/** Pseudo hook id: the App's webhook covers every installed repository. */
export const GITHUB_APP_HOOK_ID = 'github-app'

/**
 * The shipped GitHub driver, fed a fresh installation token per call (a run
 * holds its driver longer than a token lives). What differs from a token
 * connection: the repository list comes from the installation, and per-repo
 * webhooks are not ours to manage — the App's webhook already delivers.
 */
export function githubAppDriver(installationId: number): GitProviderDriver {
  const inner = async (): Promise<GitProviderDriver> => getGitDriver('github', await installationToken(installationId))
  return {
    async whoami() {
      const reg = await requireGithubApp()
      const inst = await getInstallation(reg, installationId)
      if (inst.suspended) {
        throw new AppError('github_app_installation_gone', `The GitHub App is suspended on ${inst.account}.`, 424)
      }
      return { login: inst.account, scopes: [] }
    },
    async listRepos(search) {
      const token = await installationToken(installationId)
      const out: Array<Awaited<ReturnType<GitProviderDriver['listRepos']>>[number]> = []
      for (let page = 1; page <= 10; page++) {
        const res = await ghFetch(`${API()}/installation/repositories?per_page=100&page=${page}`, { headers: ghHeaders(`Bearer ${token}`) })
        const body = await readJson(res)
        if (!res.ok) throw githubError('git_provider_error', 'the repository list', res, body)
        const rows = (body.repositories ?? []) as Array<Record<string, any>>
        for (const r of rows) {
          if (search && !String(r.full_name).toLowerCase().includes(search.toLowerCase())) continue
          out.push({
            id: String(r.id),
            fullName: String(r.full_name),
            defaultBranch: r.default_branch ?? 'main',
            private: Boolean(r.private),
            url: r.html_url ?? '',
          })
        }
        if (rows.length < 100) break
      }
      return out
    },
    listBranches: async (repo) => (await inner()).listBranches(repo),
    listCommits: async (repo, branch, limit) => (await inner()).listCommits(repo, branch, limit),
    getCommit: async (repo, sha) => (await inner()).getCommit(repo, sha),
    getCommitDiff: async (repo, sha, base) => (await inner()).getCommitDiff!(repo, sha, base),
    fetchFile: async (repo, ref, path) => (await inner()).fetchFile(repo, ref, path),
    listDir: async (repo, ref, path) => (await inner()).listDir!(repo, ref, path),
    downloadArchive: async (repo, ref) => (await inner()).downloadArchive(repo, ref),
    upsertPullRequestComment: async (repo, pr, body, commentId) =>
      (await inner()).upsertPullRequestComment!(repo, pr, body, commentId),
    async createWebhook() {
      return { id: GITHUB_APP_HOOK_ID }
    },
    async findWebhook() {
      return { id: GITHUB_APP_HOOK_ID, active: true, lastDelivery: null }
    },
    async deleteWebhook() {
      /* the App's webhook is not per repository */
    },
  }
}
