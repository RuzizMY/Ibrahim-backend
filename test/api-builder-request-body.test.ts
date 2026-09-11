import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { missingInputs, renderBody } from '../src/modules/api-builder/mock-template.js'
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
