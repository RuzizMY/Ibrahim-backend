import { Readable } from 'node:stream'
import { config } from '../../config.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError, errors } from '../../lib/errors.js'
import { finishDiff, splitUnifiedDiff } from './commit-diff.js'

/**
 * Git provider drivers (§12.1–12.2, plan 09 task 1): github | gitlab |
 * bitbucket behind one interface. Auth is a vault-held token (OAuth access
 * token or PAT) — the driver never sees how it was obtained. API bases are
 * overridable via config (tests) and per-connection baseUrl (self-hosted).
 */

export interface RepoInfo {
  id: string
  fullName: string
  defaultBranch: string
  private: boolean
  url: string
}

export interface BranchInfo {
  name: string
  sha: string
}

export interface CommitInfo {
  sha: string
  shortSha: string
  message: string
  author: string
  authorAvatar: string | null
  branch: string | null
  date: string | null
  /**
   * The provider's own permalink, '' when the payload omitted it. Kept here
   * because only the driver knows the web host — a self-hosted GitLab's web URL
   * is not derivable from the API base, so this cannot be synthesized later.
   */
  url: string
}

export interface DiffFile {
  path: string
  /** the path before a rename, else null */
  previousPath: string | null
  status: 'added' | 'removed' | 'modified' | 'renamed'
  /** null where neither the provider nor a patch says */
  additions: number | null
  deletions: number | null
  /** the hunks (from the first `@@`), or null — `omitted` says why */
  patch: string | null
  /** null with a null patch means the file changed in name or mode only */
  omitted: 'too_large' | 'binary' | 'budget' | null
}

/**
 * What changed in one commit (`base` null: against its first parent) or between
 * two (`base`...`head`, merge-base semantics on every provider).
 */
export interface CommitDiff {
  base: string | null
  head: string
  /** the provider's own page for this diff, '' where the response omits it */
  url: string
  /** commits in base...head; null for a single commit or where not reported */
  commits: number | null
  files: DiffFile[]
  /** more files changed than are listed */
  truncated: boolean
}

export interface DirEntry {
  name: string
  type: 'dir' | 'file'
}

export interface WebhookInfo {
  id: string
}

/** A hook that already exists on the repo, as the provider reports it. */
export interface ExistingWebhook {
  id: string
  /** null where the provider does not say */
  active: boolean | null
  /**
   * What happened the last time the provider tried to deliver. GitHub is the
   * only one that reports it on the listing; null everywhere else, which means
   * "not reported" and never "it worked".
   */
  lastDelivery: { ok: boolean; code: number | null; message: string | null } | null
}

export interface PullRequestComment {
  id: string
  /** the provider's own link to the comment, '' where the response omits it */
  url: string
}

export interface GitProviderDriver {
  /** validate the token; returns the account login it belongs to */
  whoami(): Promise<{ login: string; scopes: string[] }>
  listRepos(search?: string): Promise<RepoInfo[]>
  listBranches(repo: string): Promise<BranchInfo[]>
  listCommits(repo: string, branch?: string, limit?: number): Promise<CommitInfo[]>
  getCommit(repo: string, sha: string): Promise<CommitInfo>
  /**
   * The files `sha` changed — against its first parent, or against `base` when
   * given. Optional so a test fake need not implement it; every shipped driver does.
   */
  getCommitDiff?(repo: string, sha: string, base?: string): Promise<CommitDiff>
  /** raw file contents at ref, or null when the path does not exist */
  fetchFile(repo: string, ref: string, path: string): Promise<string | null>
  /**
   * One level of a directory at ref ('' is the repository root), or null when the
   * path is not a directory. Optional: detection uses it to offer folders to pick
   * from and degrades to a typed path where a driver cannot list.
   */
  listDir?(repo: string, ref: string, path: string): Promise<DirEntry[] | null>
  /** repo tarball (gzip) at ref — the runner untars it into the job container */
  downloadArchive(repo: string, ref: string): Promise<Readable>
  /**
   * docs/CI.md — write the CI summary on a pull request: edit `commentId` when
   * given, else create one. An edit of a comment that no longer exists (deleted
   * by a person) creates a fresh one instead. Needs a token that can WRITE:
   * GitHub `repo` / `pull_requests:write`, GitLab `api`, Bitbucket `pullrequest:write`.
   * Optional so a test fake need not implement it; every shipped driver does.
   */
  upsertPullRequestComment?(repo: string, pr: number, body: string, commentId: string | null): Promise<PullRequestComment>
  createWebhook(repo: string, url: string, secret: string): Promise<WebhookInfo>
  /** the hook on `repo` delivering to exactly `url`, or null when there is none */
  findWebhook(repo: string, url: string): Promise<ExistingWebhook | null>
  deleteWebhook(repo: string, webhookId: string): Promise<void>
}

export type GitProvider = 'github' | 'gitlab' | 'bitbucket'

/**
 * A provider that REFUSED us (4xx) is answered 424, not 502: an edge proxy
 * replaces a 502 with its own page, which drops both the reason and the CORS
 * headers, so the browser reports a CORS failure instead of "token lacks a scope".
 */
const providerError = (provider: string, res: Response, body: string): AppError =>
  new AppError(
    'git_provider_error',
    `${provider} API responded ${res.status}${providerReason(body)}`,
    res.status >= 400 && res.status < 500 ? 424 : 502,
    { status: res.status, body: body.slice(0, 300) },
  )

/** API calls; the archive download (requestStream) gets the longer budget. */
const GIT_API_TIMEOUT_MS = 30_000
const GIT_STREAM_TIMEOUT_MS = 10 * 60_000

/**
 * fetch with a timeout and a per-host circuit breaker: a git provider that is down
 * (or a self-hosted one that stopped answering) fails fast for 30s after five
 * straight network errors / 5xx / 429s instead of every pipeline trigger and repo
 * browse hanging on it. 4xx is an answer, not an outage, and never opens it.
 */
const gitFetch = (url: string, init: RequestInit = {}, timeoutMs = GIT_API_TIMEOUT_MS): Promise<Response> =>
  breakerFetch(`git:${hostOf(url)}`, url, init, timeoutMs, { failureThreshold: 5, cooldownMs: 30_000 })

function providerReason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string }
    const reason = parsed.error?.message ?? parsed.message
    return typeof reason === 'string' && reason ? `: ${reason.slice(0, 200)}` : ''
  } catch {
    return ''
  }
}

async function request(provider: string, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await gitFetch(url, { headers })
  const text = await res.text()
  if (!res.ok) throw providerError(provider, res, text)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function requestStream(provider: string, url: string, headers: Record<string, string>): Promise<Readable> {
  const res = await gitFetch(url, { headers }, GIT_STREAM_TIMEOUT_MS)
  if (!res.ok || !res.body) throw providerError(provider, res, await res.text().catch(() => ''))
  return Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
}

// ---- github -----------------------------------------------------------------

function github(token: string, baseUrl?: string | null): GitProviderDriver {
  const base = baseUrl ?? config.GITHUB_API_BASE
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'ibrahim-service',
  }
  const get = (path: string) => request('github', base + path, headers)

  const toCommit = (c: Record<string, any>, branch: string | null): CommitInfo => ({
    sha: c.sha,
    shortSha: String(c.sha).slice(0, 7),
    message: c.commit?.message?.split('\n')[0] ?? '',
    author: c.commit?.author?.name ?? c.author?.login ?? 'unknown',
    authorAvatar: c.author?.avatar_url ?? null,
    branch,
    date: c.commit?.author?.date ?? null,
    url: c.html_url ?? '',
  })

  return {
    async whoami() {
      const res = await gitFetch(base + '/user', { headers })
      const text = await res.text()
      if (!res.ok) throw providerError('github', res, text)
      const scopes = (res.headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      return { login: (JSON.parse(text) as { login: string }).login, scopes }
    },
    async listRepos(search) {
      const rows = (await get('/user/repos?per_page=100&sort=pushed')) as Array<Record<string, any>>
      return rows
        .filter((r) => !search || r.full_name.toLowerCase().includes(search.toLowerCase()))
        .map((r) => ({
          id: String(r.id),
          fullName: r.full_name,
          defaultBranch: r.default_branch ?? 'main',
          private: Boolean(r.private),
          url: r.html_url ?? '',
        }))
    },
    async listBranches(repo) {
      const rows = (await get(`/repos/${repo}/branches?per_page=100`)) as Array<Record<string, any>>
      return rows.map((b) => ({ name: b.name, sha: b.commit?.sha ?? '' }))
    },
    async listCommits(repo, branch, limit = 20) {
      const q = branch ? `&sha=${encodeURIComponent(branch)}` : ''
      const rows = (await get(`/repos/${repo}/commits?per_page=${limit}${q}`)) as Array<Record<string, any>>
      return rows.map((c) => toCommit(c, branch ?? null))
    },
    async getCommit(repo, sha) {
      return toCommit((await get(`/repos/${repo}/commits/${sha}`)) as Record<string, any>, null)
    },
    async getCommitDiff(repo, sha, baseSha) {
      // both routes list at most 300 files on the first page
      const body = (await get(
        baseSha ? `/repos/${repo}/compare/${baseSha}...${sha}?per_page=300` : `/repos/${repo}/commits/${sha}?per_page=300`,
      )) as Record<string, any>
      const files = (body.files ?? []) as Array<Record<string, any>>
      return finishDiff({
        base: baseSha ?? null,
        head: sha,
        url: body.html_url ?? '',
        commits: baseSha ? (body.ahead_by ?? null) : null,
        providerTruncated: files.length >= 300,
        files: files.map((f): DiffFile => {
          const status = f.status === 'added' || f.status === 'removed' ? f.status : f.status === 'renamed' || f.status === 'copied' ? 'renamed' : 'modified'
          const patch = typeof f.patch === 'string' ? f.patch : null
          // no patch: a pure rename has nothing to show; a changed file without one was
          // either binary (GitHub counts no lines for it) or too large for the API to inline
          const omitted = patch !== null ? null : (f.changes ?? 0) > 0 ? 'too_large' : status === 'renamed' ? null : 'binary'
          return {
            path: f.filename,
            previousPath: f.previous_filename ?? null,
            status,
            additions: f.additions ?? null,
            deletions: f.deletions ?? null,
            patch,
            omitted,
          }
        }),
      })
    },
    async fetchFile(repo, ref, path) {
      const res = await gitFetch(`${base}/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
        headers: { ...headers, accept: 'application/vnd.github.raw+json' },
      })
      if (res.status === 404) return null
      if (!res.ok) throw providerError('github', res, await res.text().catch(() => ''))
      return res.text()
    },
    async listDir(repo, ref, path) {
      const res = await gitFetch(`${base}/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
        headers: { ...headers, accept: 'application/vnd.github+json' },
      })
      if (res.status === 404) return null
      if (!res.ok) throw providerError('github', res, await res.text().catch(() => ''))
      const rows = (await res.json().catch(() => null)) as unknown
      // a file path answers with an object, not a listing
      if (!Array.isArray(rows)) return null
      return rows.map((r: Record<string, any>) => ({ name: String(r.name), type: r.type === 'dir' ? 'dir' : 'file' }))
    },
    downloadArchive(repo, ref) {
      return requestStream('github', `${base}/repos/${repo}/tarball/${encodeURIComponent(ref)}`, headers)
    },
    async upsertPullRequestComment(repo, pr, body, commentId) {
      const send = (url: string, method: 'POST' | 'PATCH') =>
        gitFetch(url, { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ body }) })
      let res = commentId ? await send(`${base}/repos/${repo}/issues/comments/${encodeURIComponent(commentId)}`, 'PATCH') : null
      if (!res || res.status === 404) res = await send(`${base}/repos/${repo}/issues/${pr}/comments`, 'POST')
      const text = await res.text()
      if (!res.ok) throw providerError('github', res, text)
      const c = JSON.parse(text) as { id: number; html_url?: string }
      return { id: String(c.id), url: c.html_url ?? '' }
    },
    async createWebhook(repo, url, secret) {
      const res = await gitFetch(`${base}/repos/${repo}/hooks`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          config: { url, content_type: 'json', secret },
          events: ['push', 'pull_request', 'create'],
          active: true,
        }),
      })
      const text = await res.text()
      if (!res.ok) throw providerError('github', res, text)
      return { id: String((JSON.parse(text) as { id: number }).id) }
    },
    async findWebhook(repo, url) {
      const rows = (await get(`/repos/${repo}/hooks?per_page=100`)) as Array<Record<string, any>>
      const hook = rows.find((h) => h.config?.url === url)
      if (!hook) return null
      // `unused` is a hook GitHub has never had a reason to call — not a failure
      const last = hook.last_response as { code?: number | null; status?: string; message?: string | null } | undefined
      const delivered = last && last.status !== 'unused'
      return {
        id: String(hook.id),
        active: typeof hook.active === 'boolean' ? hook.active : null,
        lastDelivery: delivered
          ? { ok: last.status === 'active', code: last.code ?? null, message: last.message ?? null }
          : null,
      }
    },
    async deleteWebhook(repo, webhookId) {
      const res = await gitFetch(`${base}/repos/${repo}/hooks/${webhookId}`, { method: 'DELETE', headers })
      if (!res.ok && res.status !== 404) throw providerError('github', res, await res.text().catch(() => ''))
    },
  }
}

// ---- gitlab -----------------------------------------------------------------

function gitlab(token: string, baseUrl?: string | null): GitProviderDriver {
  const base = baseUrl ?? config.GITLAB_API_BASE
  const headers = { authorization: `Bearer ${token}`, 'user-agent': 'ibrahim-service' }
  const get = (path: string) => request('gitlab', base + path, headers)
  const pid = (repo: string) => encodeURIComponent(repo)

  const toCommit = (c: Record<string, any>, branch: string | null): CommitInfo => ({
    sha: c.id,
    shortSha: c.short_id ?? String(c.id).slice(0, 7),
    message: c.title ?? c.message?.split('\n')[0] ?? '',
    author: c.author_name ?? 'unknown',
    authorAvatar: null,
    branch,
    date: c.created_at ?? null,
    url: c.web_url ?? '',
  })

  return {
    async whoami() {
      const user = (await get('/user')) as { username: string }
      return { login: user.username, scopes: [] }
    },
    async listRepos(search) {
      const q = search ? `&search=${encodeURIComponent(search)}` : ''
      const rows = (await get(`/projects?membership=true&per_page=100&order_by=last_activity_at${q}`)) as Array<
        Record<string, any>
      >
      return rows.map((r) => ({
        id: String(r.id),
        fullName: r.path_with_namespace,
        defaultBranch: r.default_branch ?? 'main',
        private: r.visibility !== 'public',
        url: r.web_url ?? '',
      }))
    },
    async listBranches(repo) {
      const rows = (await get(`/projects/${pid(repo)}/repository/branches?per_page=100`)) as Array<Record<string, any>>
      return rows.map((b) => ({ name: b.name, sha: b.commit?.id ?? '' }))
    },
    async listCommits(repo, branch, limit = 20) {
      const q = branch ? `&ref_name=${encodeURIComponent(branch)}` : ''
      const rows = (await get(`/projects/${pid(repo)}/repository/commits?per_page=${limit}${q}`)) as Array<
        Record<string, any>
      >
      return rows.map((c) => toCommit(c, branch ?? null))
    },
    async getCommit(repo, sha) {
      return toCommit((await get(`/projects/${pid(repo)}/repository/commits/${sha}`)) as Record<string, any>, null)
    },
    async getCommitDiff(repo, sha, baseSha) {
      let diffs: Array<Record<string, any>>
      let url = ''
      let commits: number | null = null
      let providerTruncated = false
      if (baseSha) {
        const body = (await get(
          `/projects/${pid(repo)}/repository/compare?from=${encodeURIComponent(baseSha)}&to=${encodeURIComponent(sha)}`,
        )) as Record<string, any>
        diffs = body.diffs ?? []
        url = body.web_url ?? ''
        commits = Array.isArray(body.commits) ? body.commits.length : null
        providerTruncated = Boolean(body.compare_timeout) || Boolean(body.overflow)
      } else {
        diffs = (await get(`/projects/${pid(repo)}/repository/commits/${sha}/diff?per_page=100`)) as Array<Record<string, any>>
        // one page; a commit touching more files than that is named as cut, not paged for
        providerTruncated = diffs.length >= 100
      }
      return finishDiff({
        base: baseSha ?? null,
        head: sha,
        url,
        commits,
        providerTruncated,
        files: diffs.map((d): DiffFile => {
          const text = typeof d.diff === 'string' ? d.diff : ''
          const binary = text.startsWith('Binary files')
          const tooLarge = Boolean(d.too_large) || Boolean(d.collapsed)
          const patch = !binary && !tooLarge && text ? text.replace(/\n+$/, '') : null
          const status = d.new_file ? 'added' : d.deleted_file ? 'removed' : d.renamed_file ? 'renamed' : 'modified'
          return {
            path: d.new_path ?? d.old_path,
            previousPath: d.renamed_file ? (d.old_path ?? null) : null,
            status,
            additions: null,
            deletions: null,
            patch,
            omitted: patch !== null ? null : tooLarge ? 'too_large' : binary ? 'binary' : null,
          }
        }),
      })
    },
    async fetchFile(repo, ref, path) {
      const res = await gitFetch(
        `${base}/projects/${pid(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`,
        { headers },
      )
      if (res.status === 404) return null
      if (!res.ok) throw providerError('gitlab', res, await res.text().catch(() => ''))
      return res.text()
    },
    async listDir(repo, ref, path) {
      const res = await gitFetch(
        `${base}/projects/${pid(repo)}/repository/tree?per_page=100&ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`,
        { headers },
      )
      if (res.status === 404) return null
      if (!res.ok) throw providerError('gitlab', res, await res.text().catch(() => ''))
      const rows = (await res.json().catch(() => null)) as unknown
      if (!Array.isArray(rows)) return null
      return rows.map((r: Record<string, any>) => ({ name: String(r.name), type: r.type === 'tree' ? 'dir' : 'file' }))
    },
    downloadArchive(repo, ref) {
      return requestStream(
        'gitlab',
        `${base}/projects/${pid(repo)}/repository/archive.tar.gz?sha=${encodeURIComponent(ref)}`,
        headers,
      )
    },
    async upsertPullRequestComment(repo, pr, body, commentId) {
      const notes = `${base}/projects/${pid(repo)}/merge_requests/${pr}/notes`
      const send = (url: string, method: 'POST' | 'PUT') =>
        gitFetch(url, { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ body }) })
      let res = commentId ? await send(`${notes}/${encodeURIComponent(commentId)}`, 'PUT') : null
      if (!res || res.status === 404) res = await send(notes, 'POST')
      const text = await res.text()
      if (!res.ok) throw providerError('gitlab', res, text)
      const c = JSON.parse(text) as { id: number }
      return { id: String(c.id), url: '' }
    },
    async createWebhook(repo, url, secret) {
      const res = await gitFetch(`${base}/projects/${pid(repo)}/hooks`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ url, token: secret, push_events: true, tag_push_events: true, merge_requests_events: true }),
      })
      const text = await res.text()
      if (!res.ok) throw providerError('gitlab', res, text)
      return { id: String((JSON.parse(text) as { id: number }).id) }
    },
    async findWebhook(repo, url) {
      const rows = (await get(`/projects/${pid(repo)}/hooks?per_page=100`)) as Array<Record<string, any>>
      const hook = rows.find((h) => h.url === url)
      if (!hook) return null
      return { id: String(hook.id), active: typeof hook.disabled_until === 'string' ? false : null, lastDelivery: null }
    },
    async deleteWebhook(repo, webhookId) {
      const res = await gitFetch(`${base}/projects/${pid(repo)}/hooks/${webhookId}`, { method: 'DELETE', headers })
      if (!res.ok && res.status !== 404) throw providerError('gitlab', res, await res.text().catch(() => ''))
    },
  }
}

// ---- bitbucket ----------------------------------------------------------------

/**
 * Bitbucket has two credential shapes and they do not share a scheme. An API
 * token (and the app password it replaced) belongs to a person and is sent as
 * Basic `email:token`; a repository/workspace access token and an OAuth token
 * are Bearer. Sending the first as Bearer is a 401, so the username decides.
 */
function bitbucket(token: string, baseUrl?: string | null, username?: string | null): GitProviderDriver {
  const base = baseUrl ?? config.BITBUCKET_API_BASE
  const authorization = username
    ? `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`
    : `Bearer ${token}`
  const headers = { authorization, 'user-agent': 'ibrahim-service' }
  const get = (path: string) => request('bitbucket', base + path, headers)

  /**
   * Bitbucket's `/src/{commit}/…` and `/get/{ref}.tar.gz` read the FIRST path
   * segment as the ref, so a branch named `feature/x` — encoded or not — is
   * answered with a 404 and every file in the repository looks missing. Such a
   * ref is resolved to its commit hash once per driver; a ref without a slash,
   * or one that is already a hash, goes through untouched. A failed lookup
   * falls back to the ref as given, which is no worse than before.
   */
  const resolved = new Map<string, Promise<string>>()
  const srcRef = (repo: string, ref: string): Promise<string> => {
    if (!ref.includes('/') || /^[0-9a-f]{7,40}$/i.test(ref)) return Promise.resolve(ref)
    const key = `${repo}@${ref}`
    let hit = resolved.get(key)
    if (!hit) {
      const lookup = async (kind: 'branches' | 'tags'): Promise<string | null> => {
        const r = (await get(`/repositories/${repo}/refs/${kind}/${encodeURIComponent(ref)}`).catch(() => null)) as {
          target?: { hash?: string }
        } | null
        return r?.target?.hash ?? null
      }
      hit = (async () => (await lookup('branches')) ?? (await lookup('tags')) ?? ref)()
      resolved.set(key, hit)
    }
    return hit
  }

  const toCommit = (c: Record<string, any>, branch: string | null): CommitInfo => ({
    sha: c.hash,
    shortSha: String(c.hash).slice(0, 7),
    message: c.message?.split('\n')[0] ?? '',
    author: c.author?.user?.display_name ?? c.author?.raw ?? 'unknown',
    authorAvatar: c.author?.user?.links?.avatar?.href ?? null,
    branch,
    date: c.date ?? null,
    url: c.links?.html?.href ?? '',
  })

  /** Workspaces the credential can see — the current endpoint, then the one it replaced. */
  const workspaceSlugs = async (): Promise<string[]> => {
    let page: { values?: Array<Record<string, any>> }
    try {
      page = (await get('/user/workspaces?pagelen=100')) as typeof page
    } catch (first) {
      // the first refusal is the one worth reporting: the fallback is a retired route
      page = (await get('/workspaces?role=member&pagelen=100').catch(() => {
        throw first
      })) as typeof page
    }
    const slugs = (page.values ?? []).map((v) => v.workspace?.slug ?? v.slug).filter((s): s is string => typeof s === 'string')
    return [...new Set(slugs)].slice(0, 20)
  }

  return {
    async whoami() {
      const user = (await get('/user')) as { username?: string; nickname?: string; display_name?: string }
      const login = user.username ?? user.nickname ?? user.display_name ?? username
      if (!login) throw new AppError('git_provider_error', 'bitbucket did not name the account', 502)
      return { login, scopes: [] }
    },
    async listRepos(search) {
      // Bitbucket retired the cross-workspace `/repositories?role=member` listing,
      // so repositories are read one workspace at a time.
      const q = search ? `&q=${encodeURIComponent(`name~"${search}"`)}` : ''
      const slugs = await workspaceSlugs()
      const settled = await Promise.allSettled(
        slugs.map(
          (slug) =>
            get(`/repositories/${encodeURIComponent(slug)}?pagelen=100&sort=-updated_on${q}`) as Promise<{
              values?: Array<Record<string, any>>
            }>,
        ),
      )
      // one workspace the token cannot read must not hide the ones it can
      const pages = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      const refused = settled.find((r) => r.status === 'rejected')
      if (pages.length === 0 && refused) throw (refused as PromiseRejectedResult).reason
      return pages.flatMap((page) => page.values ?? []).map((r) => ({
        id: String(r.uuid ?? r.full_name),
        fullName: r.full_name,
        defaultBranch: r.mainbranch?.name ?? 'main',
        private: Boolean(r.is_private),
        url: r.links?.html?.href ?? '',
      }))
    },
    async listBranches(repo) {
      const page = (await get(`/repositories/${repo}/refs/branches?pagelen=100`)) as {
        values?: Array<Record<string, any>>
      }
      return (page.values ?? []).map((b) => ({ name: b.name, sha: b.target?.hash ?? '' }))
    },
    async listCommits(repo, branch, limit = 20) {
      const path = branch ? `/repositories/${repo}/commits/${encodeURIComponent(branch)}` : `/repositories/${repo}/commits`
      const page = (await get(`${path}?pagelen=${limit}`)) as { values?: Array<Record<string, any>> }
      return (page.values ?? []).map((c) => toCommit(c, branch ?? null))
    },
    async getCommit(repo, sha) {
      return toCommit((await get(`/repositories/${repo}/commit/${sha}`)) as Record<string, any>, null)
    },
    async getCommitDiff(repo, sha, baseSha) {
      // Bitbucket's spec reads `source..destination`: what `sha` has that `base` lacks
      const spec = baseSha ? `${sha}..${baseSha}` : sha
      const diffText = async () => {
        const res = await gitFetch(`${base}/repositories/${repo}/diff/${spec}`, { headers })
        const text = await res.text()
        if (!res.ok) throw providerError('bitbucket', res, text)
        return text
      }
      const [stat, raw] = await Promise.all([
        get(`/repositories/${repo}/diffstat/${spec}?pagelen=500`) as Promise<{
          values?: Array<Record<string, any>>
          next?: string
        }>,
        diffText(),
      ])
      const patches = splitUnifiedDiff(raw)
      const files = (stat.values ?? []).map((v): DiffFile => {
        const path = v.new?.path ?? v.old?.path ?? ''
        const status = v.status === 'added' || v.status === 'removed' || v.status === 'renamed' ? v.status : 'modified'
        const entry = patches.get(path)
        const patch = entry?.patch ?? null
        return {
          path,
          previousPath: status === 'renamed' ? (v.old?.path ?? null) : null,
          status,
          additions: v.lines_added ?? null,
          deletions: v.lines_removed ?? null,
          patch,
          omitted: patch !== null ? null : entry?.binary ? 'binary' : null,
        }
      })
      return finishDiff({ base: baseSha ?? null, head: sha, url: '', commits: null, files, providerTruncated: Boolean(stat.next) })
    },
    async fetchFile(repo, ref, path) {
      const commit = await srcRef(repo, ref)
      const res = await gitFetch(`${base}/repositories/${repo}/src/${encodeURIComponent(commit)}/${path}`, { headers })
      if (res.status === 404) return null
      if (!res.ok) throw providerError('bitbucket', res, await res.text().catch(() => ''))
      return res.text()
    },
    async listDir(repo, ref, path) {
      const dir = path ? `${path.replace(/\/+$/, '')}/` : ''
      const commit = await srcRef(repo, ref)
      const res = await gitFetch(`${base}/repositories/${repo}/src/${encodeURIComponent(commit)}/${dir}?pagelen=100`, { headers })
      if (res.status === 404) return null
      if (!res.ok) throw providerError('bitbucket', res, await res.text().catch(() => ''))
      const page = (await res.json().catch(() => null)) as { values?: Array<Record<string, any>> } | null
      if (!page || !Array.isArray(page.values)) return null
      return page.values.map((r) => ({
        name: String(r.path ?? '').split('/').pop() ?? '',
        type: r.type === 'commit_directory' ? 'dir' : 'file',
      }))
    },
    async downloadArchive(repo, ref) {
      // bitbucket serves archives from the web host, not the API host
      const web = base.replace('api.bitbucket.org/2.0', 'bitbucket.org')
      const commit = await srcRef(repo, ref)
      return requestStream('bitbucket', `${web}/${repo}/get/${encodeURIComponent(commit)}.tar.gz`, headers)
    },
    async upsertPullRequestComment(repo, pr, body, commentId) {
      const comments = `${base}/repositories/${repo}/pullrequests/${pr}/comments`
      const send = (url: string, method: 'POST' | 'PUT') =>
        gitFetch(url, {
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ content: { raw: body } }),
        })
      let res = commentId ? await send(`${comments}/${encodeURIComponent(commentId)}`, 'PUT') : null
      if (!res || res.status === 404) res = await send(comments, 'POST')
      const text = await res.text()
      if (!res.ok) throw providerError('bitbucket', res, text)
      const c = JSON.parse(text) as { id: number; links?: { html?: { href?: string } } }
      return { id: String(c.id), url: c.links?.html?.href ?? '' }
    },
    async createWebhook(repo, url, secret) {
      const res = await gitFetch(`${base}/repositories/${repo}/hooks`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          description: 'ibrahim-pipelines',
          url,
          secret,
          active: true,
          events: ['repo:push', 'pullrequest:created', 'pullrequest:updated'],
        }),
      })
      const text = await res.text()
      if (!res.ok) throw providerError('bitbucket', res, text)
      return { id: String((JSON.parse(text) as { uuid: string }).uuid) }
    },
    async findWebhook(repo, url) {
      const page = (await get(`/repositories/${repo}/hooks?pagelen=100`)) as { values?: Array<Record<string, any>> }
      const hook = (page.values ?? []).find((h) => h.url === url)
      if (!hook) return null
      return { id: String(hook.uuid), active: typeof hook.active === 'boolean' ? hook.active : null, lastDelivery: null }
    },
    async deleteWebhook(repo, webhookId) {
      const res = await gitFetch(`${base}/repositories/${repo}/hooks/${encodeURIComponent(webhookId)}`, {
        method: 'DELETE',
        headers,
      })
      if (!res.ok && res.status !== 404) throw providerError('bitbucket', res, await res.text().catch(() => ''))
    },
  }
}

const drivers: Record<
  GitProvider,
  (token: string, baseUrl?: string | null, username?: string | null) => GitProviderDriver
> = {
  github,
  gitlab,
  bitbucket,
}

export function getGitDriver(
  provider: string,
  token: string,
  baseUrl?: string | null,
  username?: string | null,
): GitProviderDriver {
  const factory = drivers[provider as GitProvider]
  if (!factory) throw errors.badRequest('unknown_provider', `Unknown git provider: ${provider}`)
  return factory(token, baseUrl, username)
}
