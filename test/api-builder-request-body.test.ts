import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  invalidInputs,
  missingInputs,
  mockBody,
  parseCookies,
  renderBody,
  renderHeader,
  unexpectedContentType,
} from '../src/modules/api-builder/mock-template.js'
import { parseOpenApi } from '../src/modules/api-builder/openapi.js'
import { bodyFields, bodyText, registerRuntimeBodyParsers } from '../src/modules/api-builder/request-body.js'
import { mockRouteSchema } from '../src/modules/api-builder/schemas.js'

/**
 * The public runtimes (`/x/*`, `/m/*`) are called by somebody else's client, so
 * they take what an ordinary API takes. These are the two pieces that decide
 * that — body parsing and input echo/validation — exercised without a database.
 */

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(async (instance) => {
    await registerRuntimeBodyParsers(instance)
    instance.post('/echo', async (req) => ({ fields: bodyFields(req.body), raw: bodyText(req.body) }))
  })
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

describe('runtime body parsing', () => {
  it('reads named fields out of json, urlencoded and multipart bodies alike', async () => {
    const json = await app.inject({ method: 'POST', url: '/echo', payload: { name: 'neo', n: 2 } })
    expect(json.json().fields).toEqual({ name: 'neo', n: 2 })

    const form = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'name=trinity&n=2',
    })
    expect(form.json().fields).toEqual({ name: 'trinity', n: '2' })

    const boundary = '----ibrahimtest'
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="name"',
      '',
      'morpheus',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const multi = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody,
    })
    expect(multi.statusCode).toBe(200)
    expect(multi.json().fields).toMatchObject({ name: 'morpheus' })
  })

  it('keeps text, xml and an unrecognized content type as a raw body', async () => {
    const text = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello there',
    })
    expect(text.json()).toEqual({ fields: {}, raw: 'hello there' })

    const xml = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/xml' },
      payload: '<user><name>neo</name></user>',
    })
    expect(xml.json().raw).toBe('<user><name>neo</name></user>')

    const odd = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/vnd.custom+binary' },
      payload: 'anything at all',
    })
    expect(odd.statusCode).toBe(200)
    expect(odd.json().raw).toBe('anything at all')
  })
})

describe('mock response templating', () => {
  const ctx = {
    query: { q: 'hello' },
    path: { id: '42' },
    header: { 'x-tenant': 'acme' },
    body: { name: 'neo', address: { city: 'zion' } },
    rawBody: 'raw payload',
  }

  it('substitutes every scope and renders an unresolved reference empty', () => {
    const out = renderBody(
      '{"id":"{{path.id}}","q":"{{query.q}}","name":"{{body.name}}","city":"{{body.address.city}}","tenant":"{{header.x-tenant}}","raw":"{{rawBody}}","gone":"{{query.absent}}"}',
      ctx,
    )
    expect(JSON.parse(out)).toEqual({
      id: '42',
      q: 'hello',
      name: 'neo',
      city: 'zion',
      tenant: 'acme',
      raw: 'raw payload',
      gone: '',
    })
  })

  it('leaves a body with no references untouched', () => {
    expect(renderBody('{"ok":true}', ctx)).toBe('{"ok":true}')
  })
})

describe('declared input validation', () => {
  const route = mockRouteSchema.parse({
    id: 'r1',
    method: 'POST',
    path: '/orders/:id',
    status: 200,
    bodyType: 'json',
    body: '{}',
    request: {
      params: [
        { name: 'q', in: 'query', required: true },
        { name: 'x-tenant', in: 'header', required: true },
      ],
      bodyType: 'json',
      fields: [{ name: 'name', required: true }],
      validate: true,
    },
  })

  it('names every missing required input', () => {
    const missing = missingInputs(route, { query: {}, path: {}, header: {}, body: {}, rawBody: '' })
    expect(missing).toHaveLength(3)
    expect(missing.join(' ')).toContain('"q"')
    expect(missing.join(' ')).toContain('"x-tenant"')
    expect(missing.join(' ')).toContain('"name"')
  })

  it('is satisfied by a request that carries them', () => {
    expect(
      missingInputs(route, {
        query: { q: 'hi' },
        path: { id: '1' },
        header: { 'x-tenant': 'acme' },
        body: { name: 'neo' },
        rawBody: '',
      }),
    ).toEqual([])
  })

  it('a route that declares nothing requires nothing', () => {
    const bare = mockRouteSchema.parse({ id: 'r2', method: 'GET', path: '/x', status: 200, bodyType: 'text', body: 'ok' })
    expect(bare.request.validate).toBe(false)
    expect(missingInputs(bare, { query: {}, path: {}, header: {}, body: {}, rawBody: '' })).toEqual([])
  })
})

describe('mock inputs beyond the basics', () => {
  const ctx = {
    query: { q: 'a"b' },
    path: {},
    header: { 'x-tenant': 'acme' },
    cookie: parseCookies('sid=abc123; theme="dark"; bad; enc=a%20b'),
    body: mockBody([{ id: 7 }, { id: 8 }]),
    rawBody: '{"k":"v"}',
  }

  it('parses cookies and echoes them', () => {
    expect(ctx.cookie).toEqual({ sid: 'abc123', theme: 'dark', enc: 'a b' })
    expect(renderBody('{{cookie.sid}}/{{cookie.gone}}', ctx)).toBe('abc123/')
  })

  it('reads into a top-level JSON array and echoes a whole scope', () => {
    expect(renderBody('{{body.1.id}}', ctx)).toBe('8')
    expect(JSON.parse(renderBody('{"all":{{body}},"q":{{query}}}', ctx))).toEqual({
      all: [{ id: 7 }, { id: 8 }],
      q: { q: 'a"b' },
    })
  })

  it('escapes a value inside a JSON string, and leaves one outside it alone', () => {
    const out = renderBody('{"q":"{{query.q}}","echo":{{rawBody}},"esc":"\\"{{query.q}}"}', ctx, 'json')
    expect(JSON.parse(out)).toEqual({ q: 'a"b', echo: { k: 'v' }, esc: '"a"b' })
  })

  it('matches a header reference whatever its case', () => {
    expect(renderBody('{{header.X-Tenant}}', ctx)).toBe('acme')
  })

  it('mints dynamic values', () => {
    expect(renderBody('{{$uuid}}', ctx)).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number(renderBody('{{$timestamp}}', ctx))).toBeGreaterThan(1_700_000_000)
    expect(renderBody('{{$isoTimestamp}}', ctx)).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(renderBody('{{$nope}}', ctx)).toBe('')
  })

  it('renders a header value and strips what a header cannot carry', () => {
    expect(renderHeader('req-{{header.x-tenant}}', ctx)).toBe('req-acme')
    expect(renderHeader('{{query.q}}', { ...ctx, query: { q: 'a\r\nset-cookie: x=1' } })).toBe('aset-cookie: x=1')
  })

  it('describes an uploaded file part instead of carrying its bytes', () => {
    expect(mockBody({ name: 'neo', avatar: Buffer.from('12345') })).toEqual({
      name: 'neo',
      avatar: { file: true, size: 5 },
    })
  })
})

describe('typed input validation', () => {
  const route = mockRouteSchema.parse({
    id: 'r3',
    method: 'POST',
    path: '/orders',
    status: 201,
    bodyType: 'json',
    body: '{}',
    request: {
      params: [
        { name: 'page', in: 'query', type: 'integer' },
        { name: 'sid', in: 'cookie', required: true },
        { name: 'X-Debug', in: 'header', type: 'boolean' },
      ],
      bodyType: 'json',
      fields: [
        { name: 'qty', type: 'integer', required: true },
        { name: 'items', type: 'array' },
        { name: 'customer.address', type: 'object' },
      ],
      validate: true,
    },
  })
  const good = {
    query: { page: '2' },
    path: {},
    header: { 'x-debug': 'true' },
    cookie: { sid: 'abc' },
    body: { qty: 3, items: [1], customer: { address: { city: 'zion' } } },
    rawBody: '',
  }

  it('accepts inputs of the declared types, text or native', () => {
    expect(missingInputs(route, good)).toEqual([])
    expect(invalidInputs(route, good)).toEqual([])
    expect(invalidInputs(route, { ...good, body: { ...good.body, qty: '3' } })).toEqual([])
  })

  it('names each input of the wrong type, and the missing cookie', () => {
    const bad = {
      ...good,
      query: { page: '2.5' },
      header: { 'x-debug': 'maybe' },
      cookie: {},
      body: { qty: 'many', items: 'one', customer: { address: 'here' } },
    }
    expect(missingInputs(route, bad)).toEqual(['cookie param "sid"'])
    expect(invalidInputs(route, bad)).toEqual([
      'query param "page" must be integer',
      'header param "X-Debug" must be boolean',
      'body field "qty" must be integer',
      'body field "items" must be array',
      'body field "customer.address" must be object',
    ])
  })

  it('strictContentType flags a body sent as another content type, but not an absent one', () => {
    // lenient by default: named fields resolve from any body shape
    expect(unexpectedContentType(route, 'application/x-www-form-urlencoded')).toBeNull()

    const strict = mockRouteSchema.parse({ ...route, request: { ...route.request, strictContentType: true } })
    expect(unexpectedContentType(strict, 'application/x-www-form-urlencoded')).toBe('json')
    expect(unexpectedContentType(strict, 'application/vnd.api+json; charset=utf-8')).toBeNull()
    expect(unexpectedContentType(strict, undefined)).toBeNull()
    const raw = mockRouteSchema.parse({ ...strict, request: { ...strict.request, bodyType: 'raw' } })
    expect(unexpectedContentType(raw, 'text/csv')).toBeNull()
  })

  it('a param or field stored before types existed is a string', () => {
    const old = mockRouteSchema.parse({
      id: 'r4',
      method: 'GET',
      path: '/x',
      status: 200,
      bodyType: 'text',
      body: 'ok',
      request: { params: [{ name: 'q', in: 'query' }], fields: [{ name: 'f' }] },
    })
    expect(old.request.params[0]!.type).toBe('string')
    expect(old.request.fields[0]!.type).toBe('string')
  })
})

describe('openapi import carries input types', () => {
  it('maps parameter and multipart field types', () => {
    const { routes } = parseOpenApi({
      openapi: '3.0.0',
      paths: {
        '/upload/{id}': {
          post: {
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
              { name: 'sid', in: 'cookie', schema: { type: 'string' } },
            ],
            requestBody: {
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    required: ['file'],
                    properties: { file: { type: 'string', format: 'binary' }, count: { type: 'integer' } },
                  },
                },
              },
            },
            responses: { '200': { content: { 'application/json': { example: { ok: true } } } } },
          },
        },
      },
    })
    const request = routes[0]!.request
    expect(request.params).toMatchObject([
      { name: 'id', in: 'path', type: 'integer', required: true },
      { name: 'sid', in: 'cookie', type: 'string' },
    ])
    expect(request.bodyType).toBe('form-data')
    expect(request.fields).toMatchObject([
      { name: 'file', type: 'file', required: true, example: '' },
      { name: 'count', type: 'integer', required: false },
    ])
  })
})
