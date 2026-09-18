import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeStorage } from '../src/lib/storage.js'
import { generateKeyBetween } from '../src/lib/fracindex.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 18 acceptance tests: page tree (create/move/cycle/depth), the block
 * batch transaction (upsert/move/delete-cascade, stale-version 409,
 * idempotency replay, position rebalance), the doc cache, coalesced version
 * snapshots + restore, full-text search with workspace isolation, attachments,
 * and RBAC.
 *
 * Postgres + Redis required. Attachment assertions self-skip when the local
 * minio on :9000 is down, matching test/models.test.ts.
 */

const run = Date.now()

let app: FastifyInstance
let base: string
let s3Up = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let viewer: Actor
let stranger: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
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
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

async function createPage(payload: Record<string, unknown> = {}, actor: Actor = owner): Promise<Record<string, never>> {
  const res = await app.inject(asActor(actor, { method: 'POST', url: '/api/v1/pages', payload }))
  expect(res.statusCode).toBe(201)
  return res.json()
}

interface Upsert {
  id: string
  parentId: string | null
  type: string
  props?: Record<string, unknown>
  content?: unknown
  position: string
}

function textContent(text: string): unknown {
  return [{ type: 'text', text, styles: {} }]
}

async function patchBlocks(
  pageId: string,
  ops: { upserts?: Upsert[]; moves?: unknown[]; deletes?: string[] },
  extra: { baseVersion?: number | null; force?: boolean; idempotencyKey?: string; actor?: Actor } = {},
) {
  const actor = extra.actor ?? owner
  return app.inject(
    asActor(actor, {
      method: 'PATCH',
      url: `/api/v1/pages/${pageId}/blocks`,
      headers: extra.idempotencyKey ? { 'idempotency-key': extra.idempotencyKey } : {},
      payload: {
        baseVersion: extra.baseVersion === undefined ? null : extra.baseVersion,
        force: extra.force ?? false,
        clientId: `test-${run}`,
        ops: { upserts: ops.upserts ?? [], moves: ops.moves ?? [], deletes: ops.deletes ?? [] },
      },
    }),
  )
}

/** Streaming SSE client over fetch; accumulates the raw wire text. */
interface SseClient {
  status: number
  readonly text: string
  waitFor: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<boolean>
  close: () => void
}

const openClients: SseClient[] = []

async function openSse(path: string, headers: Record<string, string> = {}): Promise<SseClient> {
  const controller = new AbortController()
  const res = await fetch(base + path, { headers, signal: controller.signal })
  let text = ''
  if (res.ok && res.body) {
    const decoder = new TextDecoder()
    const reader = res.body.getReader()
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
    })().catch(() => {})
  }
  const client: SseClient = {
    status: res.status,
    get text() {
      return text
    },
    waitFor: async (predicate, timeoutMs = 3000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (predicate(text)) return true
        await new Promise((r) => setTimeout(r, 15))
      }
      return predicate(text)
    },
    close: () => controller.abort(),
  }
  openClients.push(client)
  return client
}

beforeAll(async () => {
  app = await buildApp()
  // a real listener is needed for the SSE assertions; inject() cannot stream
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  owner = await register('pg-owner')
  viewer = await register('pg-viewer')
  stranger = await register('pg-stranger')

  // viewer joins the owner's workspace with the viewer role
  const add = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-pg-viewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer = { ...viewer, workspaceId: owner.workspaceId }

  s3Up = await fetch(`${config.S3_ENDPOINT}/minio/health/live`)
    .then((r) => r.ok)
    .catch(() => false)
})

afterAll(async () => {
  for (const client of openClients) client.close()
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeStorage()
  await closeDb()
})

describe('pages — creation and the document cache', () => {
  it('a new page starts at version 1 with an empty document', async () => {
    const created = await createPage({ title: 'Fresh' })
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${created.id}` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.version).toBe(1)
    expect(body.doc).toEqual([])
    expect(body.blockCount).toBe(0)
    expect(body.breadcrumb).toHaveLength(1)
  })

  it('upserts materialize a nested document and keep doc_version in step', async () => {
    const page = await createPage({ title: 'Doc' })
    const a = generateKeyBetween(null, null)
    const b = generateKeyBetween(a, null)

    const res = await patchBlocks(page.id, {
      upserts: [
        { id: `h1-${run}`, parentId: null, type: 'heading', props: { level: 1 }, content: textContent('Title'), position: a },
        { id: `p1-${run}`, parentId: null, type: 'paragraph', content: textContent('Body'), position: b },
        {
          id: `li1-${run}`,
          parentId: `p1-${run}`,
          type: 'bulletListItem',
          content: textContent('Nested'),
          position: generateKeyBetween(null, null),
        },
      ],
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().version).toBe(2)

    const flat = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/blocks` }))
    expect(flat.json().items).toHaveLength(3)
    expect(flat.json().version).toBe(2)

    const detail = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    const doc = detail.json().doc
    expect(doc.map((b: { id: string }) => b.id)).toEqual([`h1-${run}`, `p1-${run}`])
    expect(doc[1].children.map((b: { id: string }) => b.id)).toEqual([`li1-${run}`])
    // children live only as rows — never inside the parent's stored content
    expect(JSON.stringify(doc[1].content)).not.toContain(`li1-${run}`)
    expect(detail.json().blockCount).toBe(3)
  })

  it('rejects a stale baseVersion with the current version in details', async () => {
    const page = await createPage()
    await patchBlocks(page.id, {
      upserts: [{ id: `s1-${run}`, parentId: null, type: 'paragraph', content: textContent('one'), position: 'a0' }],
    })

    const stale = await patchBlocks(
      page.id,
      { upserts: [{ id: `s2-${run}`, parentId: null, type: 'paragraph', content: textContent('two'), position: 'a1' }] },
      { baseVersion: 1 },
    )
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('stale_page_version')
    expect(stale.json().error.details.currentVersion).toBe(2)
  })

  it('replaying a batch with the same Idempotency-Key does not bump the version', async () => {
    const page = await createPage()
    const key = `pages-idem-${run}`
    const ops = {
      upserts: [{ id: `idem1-${run}`, parentId: null, type: 'paragraph', content: textContent('once'), position: 'a0' }],
    }

    const first = await patchBlocks(page.id, ops, { idempotencyKey: key })
    expect(first.statusCode).toBe(200)
    const second = await patchBlocks(page.id, ops, { idempotencyKey: key })
    expect(second.statusCode).toBe(200)
    expect(second.json()).toEqual(first.json())

    const detail = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    expect(detail.json().version).toBe(first.json().version)
  })

  it('deleting a parent block soft-deletes the whole subtree', async () => {
    const page = await createPage()
    await patchBlocks(page.id, {
      upserts: [
        { id: `root1-${run}`, parentId: null, type: 'paragraph', content: textContent('root'), position: 'a0' },
        { id: `kid1-${run}`, parentId: `root1-${run}`, type: 'paragraph', content: textContent('kid'), position: 'a0' },
        { id: `grand1-${run}`, parentId: `kid1-${run}`, type: 'paragraph', content: textContent('grand'), position: 'a0' },
        { id: `keep1-${run}`, parentId: null, type: 'paragraph', content: textContent('keep'), position: 'a1' },
      ],
    })

    const del = await patchBlocks(page.id, { deletes: [`root1-${run}`] })
    expect(del.statusCode).toBe(200)

    const detail = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    expect(detail.json().doc.map((b: { id: string }) => b.id)).toEqual([`keep1-${run}`])
    expect(detail.json().blockCount).toBe(1)
  })

  it('rebalances after a pathological run of inserts and preserves the ordering', async () => {
    const page = await createPage()
    const left = generateKeyBetween(null, null)
    const right = generateKeyBetween(left, null)
    await patchBlocks(page.id, {
      upserts: [
        { id: `edge-l-${run}`, parentId: null, type: 'paragraph', content: textContent('L'), position: left },
        { id: `edge-r-${run}`, parentId: null, type: 'paragraph', content: textContent('R'), position: right },
      ],
    })

    // Always insert immediately after the left edge — the worst case for key
    // growth. The client mirrors the server's positions locally and applies the
    // `rebalanced` patch from every response: that is the contract the real
    // editor implements (hooks/api/usePageEditor.ts), and without honouring it
    // the next key would be computed from a key the server has already
    // rewritten.
    const local = new Map<string, string>([
      [`edge-l-${run}`, left],
      [`edge-r-${run}`, right],
    ])
    const expected = [`edge-l-${run}`]
    let rebalancedAtLeastOnce = false

    for (let i = 0; i < 200; i++) {
      const id = `sq${i}-${run}`
      const anchor = local.get(expected[expected.length - 1]!)!
      const position = generateKeyBetween(anchor, local.get(`edge-r-${run}`)!)
      const res = await patchBlocks(page.id, {
        upserts: [{ id, parentId: null, type: 'paragraph', content: textContent(String(i)), position }],
      })
      expect(res.statusCode).toBe(200)
      local.set(id, position)

      const rebalanced = res.json().rebalanced as Array<{ id: string; position: string }>
      if (rebalanced.length > 0) rebalancedAtLeastOnce = true
      for (const r of rebalanced) local.set(r.id, r.position)

      expected.push(id)
    }
    expected.push(`edge-r-${run}`)

    // the point of the exercise: keys did blow past the cap and were re-keyed
    expect(rebalancedAtLeastOnce).toBe(true)

    const flat = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/blocks` }))
    const items = flat.json().items as Array<{ id: string; position: string }>
    expect(items.every((i) => i.position.length <= 40)).toBe(true)
    expect(new Set(items.map((i) => i.position)).size).toBe(items.length)

    const detail = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    expect(detail.json().doc.map((b: { id: string }) => b.id)).toEqual(expected)
  }, 120_000)

  it('refuses an upsert for a block owned by another page', async () => {
    const first = await createPage()
    const second = await createPage()
    await patchBlocks(first.id, {
      upserts: [{ id: `own-${run}`, parentId: null, type: 'paragraph', content: textContent('mine'), position: 'a0' }],
    })

    const steal = await patchBlocks(second.id, {
      upserts: [{ id: `own-${run}`, parentId: null, type: 'paragraph', content: textContent('theirs'), position: 'a0' }],
    })
    expect(steal.statusCode).toBe(409)
    expect(steal.json().error.code).toBe('block_owned_by_other_page')
  })
})

describe('pages — tree', () => {
  it('nests three levels and returns children in position order', async () => {
    const root = await createPage({ title: `tree-root-${run}` })
    const mid = await createPage({ title: 'mid', parentId: root.id })
    await createPage({ title: 'leaf', parentId: mid.id })

    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/tree?rootId=${root.id}` }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items
    expect(items).toHaveLength(1)
    expect(items[0].children[0].id).toBe(mid.id)
    expect(items[0].children[0].children[0].title).toBe('leaf')
  })

  it('refuses to move a page into its own descendant', async () => {
    const parent = await createPage({ title: 'cycle-parent' })
    const child = await createPage({ title: 'cycle-child', parentId: parent.id })

    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/pages/${parent.id}/move`, payload: { parentId: child.id } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('page_cycle')
  })

  it('archives descendants on delete and brings them back on restore', async () => {
    const parent = await createPage({ title: 'trash-parent' })
    const child = await createPage({ title: 'trash-child', parentId: parent.id })

    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/pages/${parent.id}` }))
    expect(del.statusCode).toBe(204)

    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${child.id}` }))
    expect(gone.json().archivedAt).not.toBeNull()

    const restored = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/pages/${parent.id}/restore` }))
    expect(restored.statusCode).toBe(200)
    const back = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${child.id}` }))
    expect(back.json().archivedAt).toBeNull()
  })
})

describe('pages — versions', () => {
  it('coalesces same-author saves into one snapshot but always snapshots on author switch', async () => {
    const page = await createPage({ title: 'history' })

    // grant the viewer edit rights for this test only
    await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
        payload: { role: 'editor' },
      }),
    )

    await patchBlocks(page.id, {
      upserts: [{ id: `v1-${run}`, parentId: null, type: 'paragraph', content: textContent('a'), position: 'a0' }],
    })
    await patchBlocks(page.id, {
      upserts: [{ id: `v1-${run}`, parentId: null, type: 'paragraph', content: textContent('ab'), position: 'a0' }],
    })

    const afterOwner = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/versions` }))
    expect(afterOwner.json().items).toHaveLength(1)

    await patchBlocks(
      page.id,
      { upserts: [{ id: `v2-${run}`, parentId: null, type: 'paragraph', content: textContent('b'), position: 'a1' }] },
      { actor: viewer },
    )
    const afterViewer = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/versions` }))
    expect(afterViewer.json().items).toHaveLength(2)

    // a manual snapshot ignores the coalescing policy entirely
    const manual = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/pages/${page.id}/versions`, payload: { label: 'checkpoint' } }),
    )
    expect(manual.statusCode).toBe(201)
    expect(manual.json().kind).toBe('manual')

    await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
        payload: { role: 'viewer' },
      }),
    )
  })

  it('restores a snapshot and records the pre-restore state', async () => {
    const page = await createPage({ title: 'restore-me' })
    await patchBlocks(page.id, {
      upserts: [{ id: `r1-${run}`, parentId: null, type: 'paragraph', content: textContent('original'), position: 'a0' }],
    })
    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/versions` }))
    const target = versions.json().items[0]

    await patchBlocks(page.id, {
      upserts: [{ id: `r1-${run}`, parentId: null, type: 'paragraph', content: textContent('edited'), position: 'a0' }],
    })

    const restored = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/pages/${page.id}/versions/${target.id}/restore` }),
    )
    expect(restored.statusCode).toBe(200)
    expect(JSON.stringify(restored.json().doc)).toContain('original')
    // block ids survive a restore so future block-anchored comments would too
    expect(restored.json().doc[0].id).toBe(`r1-${run}`)

    const after = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/versions` }))
    expect(after.json().items.some((v: { kind: string }) => v.kind === 'restore')).toBe(true)
  })
})

describe('pages — search', () => {
  it('matches title, body and prefixes, and never leaks across workspaces', async () => {
    const page = await createPage({ title: `Quarterly Roadmap ${run}` })
    await patchBlocks(page.id, {
      upserts: [
        {
          id: `srch-${run}`,
          parentId: null,
          type: 'paragraph',
          content: textContent('shipping cadence for the platform'),
          position: 'a0',
        },
      ],
    })

    const hit = async (q: string, actor: Actor = owner) => {
      const res = await app.inject(
        asActor(actor, { method: 'GET', url: `/api/v1/pages/search?q=${encodeURIComponent(q)}` }),
      )
      expect(res.statusCode).toBe(200)
      return res.json().items as Array<{ id: string; snippet: string }>
    }

    expect((await hit('roadmap')).some((i) => i.id === page.id)).toBe(true)
    expect((await hit('cadence')).some((i) => i.id === page.id)).toBe(true)
    // the prefix path is what makes the quick switcher usable
    expect((await hit('roa')).some((i) => i.id === page.id)).toBe(true)

    // the isolation assertion that matters most: scoping is manual per query
    expect((await hit('roadmap', stranger)).some((i) => i.id === page.id)).toBe(false)
    expect((await hit('cadence', stranger))).toHaveLength(0)
  })
})

describe('pages — commit references', () => {
  it('indexes a commitRef for search and re-saving it writes nothing', async () => {
    const page = await createPage({ title: `Feature spec ${run}` })
    const blockId = `commit-${run}`
    const upsert = {
      id: blockId,
      parentId: null,
      type: 'paragraph',
      content: [
        { type: 'text', text: 'implemented in ', styles: {} },
        {
          type: 'commitRef',
          props: {
            projectId: '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234',
            sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
            shortSha: `zz${run}`,
            repo: 'acme/web',
            branch: 'main',
            message: 'feat: quarterly rollup',
            author: 'Rin',
            date: '2026-08-01T09:15:00.000Z',
            url: 'https://github.test/acme/web/commit/a1b2c3d',
            runStatus: 'ready',
            appName: 'Shop',
          },
        },
      ],
      position: 'a0',
    }

    const first = await patchBlocks(page.id, { upserts: [upsert] })
    expect(first.statusCode, first.body).toBe(200)
    const version = first.json().version

    // the chip's own text reaches plain_text → search_tsv, so "which page mentions
    // this commit" is answerable
    const search = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/pages/search?q=${encodeURIComponent(`zz${run}`)}` }),
    )
    expect(search.json().items.some((i: { id: string }) => i.id === page.id)).toBe(true)
    const rollup = await app.inject(
      asActor(owner, { method: 'GET', url: '/api/v1/pages/search?q=quarterly' }),
    )
    expect(rollup.json().items.some((i: { id: string }) => i.id === page.id)).toBe(true)

    // The node survives the jsonb round trip byte for byte — which is what lets
    // the client's snapshot hash match the server's and keeps an untouched
    // document producing an EMPTY batch. (That the diff emits nothing is asserted
    // where the diff lives: lib/blocknote/mapping.test.ts in the web repo.)
    const rows = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/blocks` }))
    const stored = rows.json().items.find((b: { id: string }) => b.id === blockId)
    expect(stored.content).toEqual(upsert.content)

    // re-sending the identical block changes nothing about it
    const again = await patchBlocks(page.id, { upserts: [upsert] }, { baseVersion: version })
    expect(again.statusCode, again.body).toBe(200)
    const after = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/blocks` }))
    expect(after.json().items.find((b: { id: string }) => b.id === blockId).content).toEqual(upsert.content)
  })
})

describe('pages — attachments', () => {
  it('uploads, serves through a self-authenticating redirect, and rejects tampering', async () => {
    if (!s3Up) return // minio down — uploads self-skip like other infra-dependent suites
    const page = await createPage({ title: 'with-files' })

    const boundary = '----pagesboundary'
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\n` +
          'Content-Type: text/plain\r\n\r\n',
      ),
      Buffer.from('hello attachment'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])

    const up = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/pages/${page.id}/attachments`,
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      }),
    )
    expect(up.statusCode).toBe(201)
    const attachment = up.json()
    expect(attachment.sizeBytes).toBe(16)
    expect(attachment.url).toContain('/attachments/')
    expect(attachment.url).toContain('?t=')

    // the URL must work with no cookie at all — <img> requests are cross-origin
    // and the session cookie is sameSite: 'lax'
    const path = attachment.url.slice(attachment.url.indexOf('/api/v1/'))
    const download = await app.inject({ method: 'GET', url: path })
    expect(download.statusCode).toBe(302)
    expect(download.headers.location).toContain(config.S3_BUCKET)

    const tampered = await app.inject({ method: 'GET', url: `${path.slice(0, -2)}xx` })
    expect(tampered.statusCode).toBe(401)
  })
})

describe('pages — positions', () => {
  it('a new last child never reuses the key of an archived sibling', async () => {
    const parent = await createPage({ title: 'Pos parent' })
    await createPage({ title: 'one', parentId: parent.id })
    const two = await createPage({ title: 'two', parentId: parent.id })
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/pages/${two.id}` }))
    expect(del.statusCode).toBe(204)
    // used to 500 on the (parent_id, position) unique index
    const three = await createPage({ title: 'three', parentId: parent.id })
    const restore = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/pages/${two.id}/restore` }))
    expect(restore.statusCode).toBe(200)
    expect(three.position).not.toBe(two.position)
  })
})

describe('pages — RBAC', () => {
  it('viewers cannot write blocks and non-members cannot read pages', async () => {
    const page = await createPage({ title: 'guarded' })

    const asViewer = await patchBlocks(
      page.id,
      { upserts: [{ id: `nope-${run}`, parentId: null, type: 'paragraph', content: textContent('x'), position: 'a0' }] },
      { actor: viewer },
    )
    expect(asViewer.statusCode).toBe(403)

    const asStranger = await app.inject(asActor(stranger, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    expect(asStranger.statusCode).toBe(404)
  })

  it('permanent deletion requires admin', async () => {
    const page = await createPage({ title: 'perm' })

    // grant editor-but-not-admin and confirm ?permanent=1 is refused
    await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
        payload: { role: 'editor' },
      }),
    )
    const refused = await app.inject(
      asActor(viewer, { method: 'DELETE', url: `/api/v1/pages/${page.id}?permanent=1` }),
    )
    expect(refused.statusCode).toBe(403)

    const allowed = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/pages/${page.id}?permanent=1` }))
    expect(allowed.statusCode).toBe(204)

    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}` }))
    expect(gone.statusCode).toBe(404)

    await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
        payload: { role: 'viewer' },
      }),
    )
  })
})

describe('pages — realtime', () => {
  it('broadcasts block batches on page:<id> and scopes tickets to members', async () => {
    const page = await createPage({ title: 'live' })
    const channel = `page:${page.id}`
    const cookie = owner.cookie.split(';')[0]!

    const ticketRes = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [channel] } }),
    )
    expect(ticketRes.statusCode).toBe(201)
    const token = ticketRes.json().token as string

    // no cookie — EventSource cannot set headers, so the ticket alone must authenticate
    const sse = await openSse(`/api/v1/stream/${encodeURIComponent(channel)}?token=${encodeURIComponent(token)}`)
    expect(sse.status).toBe(200)

    await patchBlocks(page.id, {
      upserts: [{ id: `rt-${run}`, parentId: null, type: 'paragraph', content: textContent('live edit'), position: 'a0' }],
    })

    expect(await sse.waitFor((t) => t.includes('page.blocks'))).toBe(true)
    expect(sse.text).toContain(`rt-${run}`)
    // the sender's own clientId rides along so it can suppress its own echo
    expect(sse.text).toContain(`test-${run}`)
    sse.close()

    // a non-member cannot even mint a ticket for the channel
    const denied = await app.inject(
      asActor(stranger, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [channel] } }),
    )
    expect(denied.statusCode).toBe(403)

    // metadata edits ride the same channel
    const metaSse = await openSse(`/api/v1/stream/${encodeURIComponent(channel)}`, { cookie })
    await app.inject(asActor(owner, { method: 'PATCH', url: `/api/v1/pages/${page.id}`, payload: { title: 'renamed' } }))
    expect(await metaSse.waitFor((t) => t.includes('page.meta') && t.includes('renamed'))).toBe(true)
    metaSse.close()
  })

  it('tracks presence in Redis and expires stale entries', async () => {
    const page = await createPage({ title: 'presence' })

    const beat = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/pages/${page.id}/presence`, payload: { name: 'Owner' } }),
    )
    expect(beat.statusCode).toBe(200)

    const now = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/presence` }))
    expect(now.json().items).toHaveLength(1)
    expect(now.json().items[0]).toMatchObject({ userId: owner.userId, name: 'Owner' })

    // a heartbeat older than the 45s staleness window is dropped (and HDEL'd) on read
    await app.redis.hset(
      `pres:page:${page.id}`,
      stranger.userId,
      JSON.stringify({ name: 'Ghost', at: Date.now() - 60_000 }),
    )
    const pruned = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${page.id}/presence` }))
    expect(pruned.json().items.map((i: { userId: string }) => i.userId)).toEqual([owner.userId])
    expect(await app.redis.hexists(`pres:page:${page.id}`, stranger.userId)).toBe(0)
  })
})
