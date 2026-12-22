import { describe, expect, it } from 'vitest'
import { importPostman } from '../src/modules/api-builder/postman.js'

/** Postman carries form bodies as rows; so does the editor, so they survive import. */
const collection = (body: Record<string, unknown>) => ({
  info: { name: 'Fixtures', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [{ name: 'create', request: { method: 'POST', url: 'https://api.example.com/users', body } }],
})

describe('postman body import', () => {
  it('imports urlencoded rows with their serialization', () => {
    const out = importPostman(
      collection({
        mode: 'urlencoded',
        urlencoded: [
          { key: 'name', value: 'neo' },
          { key: 'city', value: 'zion', disabled: true },
        ],
      }) as unknown as Record<string, unknown>,
    )
    const item = out.items[0] as { bodyMode?: string; body?: string; bodyForm?: { name: string; enabled: boolean }[] }
    expect(item.bodyMode).toBe('x-www-form-urlencoded')
    expect(item.bodyForm).toEqual([
      { name: 'name', value: 'neo', enabled: true },
      { name: 'city', value: 'zion', enabled: false },
    ])
    // a disabled row is kept in the table and left out of the payload
    expect(item.body).toBe('name=neo')
  })

  it('imports multipart rows and skips file parts', () => {
    const out = importPostman(
      collection({
        mode: 'formdata',
        formdata: [
          { key: 'name', value: 'trinity', type: 'text' },
          { key: 'avatar', type: 'file' },
        ],
      }) as unknown as Record<string, unknown>,
    )
    const item = out.items[0] as { bodyMode?: string; bodyForm?: { name: string }[] }
    expect(item.bodyMode).toBe('form-data')
    expect(item.bodyForm).toEqual([{ name: 'name', value: 'trinity', enabled: true }])
  })

  it('keeps a raw body raw, and a json-flagged raw body json', () => {
    const raw = importPostman(collection({ mode: 'raw', raw: 'hello' }) as unknown as Record<string, unknown>)
    expect((raw.items[0] as { bodyMode?: string }).bodyMode).toBe('raw')

    const json = importPostman(
      collection({ mode: 'raw', raw: '{"a":1}', options: { raw: { language: 'json' } } }) as unknown as Record<string, unknown>,
    )
    const item = json.items[0] as { bodyMode?: string; body?: string }
    expect(item.bodyMode).toBe('json')
    expect(item.body).toBe('{"a":1}')
  })

  it('leaves a request with no body alone', () => {
    const out = importPostman(collection({}) as unknown as Record<string, unknown>)
    expect(out.items[0]).not.toHaveProperty('bodyMode')
  })
})
