import { v7 as newId } from 'uuid'
import { errors } from '../../lib/errors.js'
import { httpMethodSchema, type CollectionItem } from './schemas.js'

/**
 * Postman Collection v2.1 → §15.1 collection mapping: folders (items with an
 * `item` array), http requests (method, url, headers, raw body), auth →
 * bearer where possible (collection-level auth inherited by requests that
 * don't override it).
 */

interface PostmanAuth {
  type?: string
  bearer?: Array<{ key?: string; value?: string }> | { token?: string }
}

interface PostmanUrl {
  raw?: string
  protocol?: string
  host?: string[] | string
  path?: string[] | string
  query?: Array<{ key?: string; value?: string; disabled?: boolean }>
}

interface PostmanRequest {
  method?: string
  url?: PostmanUrl | string
  header?: Array<{ key?: string; value?: string; disabled?: boolean }>
  body?: { mode?: string; raw?: string }
  auth?: PostmanAuth
}

interface PostmanItem {
  name?: string
  item?: PostmanItem[]
  request?: PostmanRequest
  auth?: PostmanAuth
}

interface PostmanCollection {
  info?: { name?: string; schema?: string }
  item?: PostmanItem[]
  auth?: PostmanAuth
}

function bearerToken(auth: PostmanAuth | undefined): string | null {
  if (!auth || auth.type !== 'bearer') return null
  if (Array.isArray(auth.bearer)) {
    const entry = auth.bearer.find((b) => b.key === 'token') ?? auth.bearer[0]
    return entry?.value ?? null
  }
  return auth.bearer?.token ?? null
}

function urlString(url: PostmanUrl | string | undefined): { url: string; query: Array<{ name: string; value: string; enabled: boolean }> } {
  if (!url) return { url: '', query: [] }
  if (typeof url === 'string') return { url, query: [] }
  const query = (url.query ?? [])
    .filter((q) => q.key)
    .map((q) => ({ name: q.key!, value: q.value ?? '', enabled: q.disabled !== true }))
  if (url.raw) {
    // strip the query string — it is carried structurally
    return { url: url.raw.split('?')[0]!, query }
  }
  const host = Array.isArray(url.host) ? url.host.join('.') : (url.host ?? '')
  const path = Array.isArray(url.path) ? url.path.join('/') : (url.path ?? '')
  const proto = url.protocol ? `${url.protocol}://` : ''
  return { url: `${proto}${host}${path ? `/${path}` : ''}`, query }
}

function mapItem(item: PostmanItem, inheritedToken: string | null): CollectionItem {
  const name = item.name ?? 'Untitled'
  if (Array.isArray(item.item)) {
    const token = bearerToken(item.auth) ?? inheritedToken
    return {
      type: 'folder',
      id: newId(),
      name,
      children: item.item.map((child) => mapItem(child, token)),
    }
  }
  const req = item.request ?? {}
  const method = httpMethodSchema.safeParse((req.method ?? 'GET').toUpperCase())
  const { url, query } = urlString(req.url)
  const token = bearerToken(req.auth) ?? inheritedToken
  return {
    type: 'http',
    id: newId(),
    name,
    method: method.success ? method.data : 'GET',
    url,
    headers: (req.header ?? [])
      .filter((h) => h.key)
      .map((h) => ({ name: h.key!, value: h.value ?? '', enabled: h.disabled !== true })),
    query,
    body: req.body?.mode === 'raw' && req.body.raw ? req.body.raw : undefined,
    auth: token ? { type: 'bearer', token } : { type: 'none' },
  }
}

export function importPostman(data: Record<string, unknown>): { name: string; items: CollectionItem[] } {
  const collection = data as PostmanCollection
  if (!collection.info || !Array.isArray(collection.item)) {
    throw errors.badRequest('invalid_postman', 'Expected a Postman v2.x collection with info and item[]')
  }
  const token = bearerToken(collection.auth)
  return {
    name: collection.info.name ?? 'Imported collection',
    items: collection.item.map((item) => mapItem(item, token)),
  }
}
