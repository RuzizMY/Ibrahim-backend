import { describe, expect, it } from 'vitest'
import { decodeBinaryParam } from '../src/modules/query-proxy/sql.js'

/**
 * Row-editor writes to BLOB / bytea columns: the browser sends
 * `{ $binary: <base64> }` and the binder turns it into a Buffer, so the driver
 * writes exact bytes instead of a string it might reinterpret.
 */
describe('decodeBinaryParam', () => {
  it('decodes the one-key $binary shape into a Buffer', () => {
    const text = '{"a":1,"path":"C:\\\\x"}'
    const out = decodeBinaryParam({ $binary: Buffer.from(text, 'utf8').toString('base64') })
    expect(Buffer.isBuffer(out)).toBe(true)
    expect((out as Buffer).toString('utf8')).toBe(text)
  })

  it('decodes an empty value to an empty Buffer', () => {
    const out = decodeBinaryParam({ $binary: '' })
    expect(Buffer.isBuffer(out) && (out as Buffer).length).toBe(0)
  })

  it('leaves every other value alone', () => {
    const obj = { $binary: 'AA==', other: 1 }
    expect(decodeBinaryParam(obj)).toBe(obj)
    expect(decodeBinaryParam('{"$binary":"AA=="}')).toBe('{"$binary":"AA=="}')
    expect(decodeBinaryParam(null)).toBe(null)
    expect(decodeBinaryParam(42)).toBe(42)
    const arr = ['$binary']
    expect(decodeBinaryParam(arr)).toBe(arr)
  })

  it('refuses a $binary that is not base64', () => {
    expect(() => decodeBinaryParam({ $binary: 'not base64!' })).toThrow(/base64/)
    expect(() => decodeBinaryParam({ $binary: 12 })).toThrow(/base64/)
  })
})
