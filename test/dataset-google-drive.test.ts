import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import {
  clearGoogleTokens,
  mintAccessToken,
  parseServiceAccount,
} from '../src/modules/data-sources/google.js'
import { CONNECTOR_REGISTRY } from '../src/modules/data-sources/registry.js'
import { tabulateSheetValues } from '../src/modules/datasets/google-drive.js'
import { createDatasetSchema, datasetSourceSchema } from '../src/modules/datasets/schemas.js'

/**
 * PLAN_12 D0.3 — datasets that live in someone's Google Drive.
 *
 * Pure, like the D0.2 suite: the key is generated in-process and `fetch` is
 * stubbed, so the auth path and the tabular path are both exercised without a
 * network, a database or a Google project. What is being asserted is that a
 * Drive file answers the same question an uploaded file answers — same typing,
 * same row ceiling — and that the ways in are constrained: a file is named by
 * ID, never by URL, and a credential has nowhere to travel from the browser.
 */

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const keyFile = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'ibrahim-analytics',
    client_email: 'datasets@ibrahim-analytics.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token',
    ...over,
  })

describe('service account key', () => {
  it('reads the three fields it uses and defaults the token endpoint', () => {
    const sa = parseServiceAccount(keyFile({ token_uri: undefined }))
    expect(sa.clientEmail).toBe('datasets@ibrahim-analytics.iam.gserviceaccount.com')
    expect(sa.tokenUri).toBe('https://oauth2.googleapis.com/token')
  })

  it('un-escapes a private key pasted through a form', () => {
    const escaped = privateKey.replace(/\n/g, '\\n')
    expect(parseServiceAccount(keyFile({ private_key: escaped })).privateKey).toBe(privateKey)
  })

  it('names the wrong file rather than failing later at token time', () => {
    // An OAuth client secret is the file people reach for first.
    const oauth = JSON.stringify({ web: { client_id: 'x', client_secret: 'y' } })
    expect(() => parseServiceAccount(oauth)).toThrow(/client_email/)
    expect(() => parseServiceAccount('not json')).toThrow(/JSON file Google issued/)
    expect(() => parseServiceAccount(keyFile({ private_key: 'ssh-rsa AAAA' }))).toThrow(/PKCS#8/)
  })

  it('refuses a token_uri that is not https, so a key file cannot redirect the assertion', () => {
    expect(parseServiceAccount(keyFile({ token_uri: 'http://attacker.test/token' })).tokenUri).toBe(
      'https://oauth2.googleapis.com/token',
    )
  })
})

describe('minting a token', () => {
  beforeEach(() => clearGoogleTokens())
  afterEach(() => vi.unstubAllGlobals())

  it('sends a signed JWT bearer assertion and caches the token it gets back', async () => {
    const calls: Array<Record<string, string>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        calls.push(Object.fromEntries(new URLSearchParams(init.body)))
        return new Response(JSON.stringify({ access_token: 'ya29.token', expires_in: 3600 }), {
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    const sa = parseServiceAccount(keyFile())
    expect(await mintAccessToken(sa)).toBe('ya29.token')
    // A second call inside the lifetime is free — a dashboard of twelve panels
    // must not mint twelve tokens.
    expect(await mintAccessToken(sa)).toBe('ya29.token')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')

    const [header, payload] = calls[0]!.assertion!.split('.')
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toMatchObject({ alg: 'RS256' })
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString())
    expect(claims.iss).toBe('datasets@ibrahim-analytics.iam.gserviceaccount.com')
    expect(claims.aud).toBe('https://oauth2.googleapis.com/token')
    expect(claims.scope).toContain('drive.readonly')
    expect(claims.scope).toContain('spreadsheets.readonly')
  })

  it("passes Google's own refusal through rather than a generic failure", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    await expect(mintAccessToken(parseServiceAccount(keyFile()))).rejects.toThrow(/Invalid JWT Signature/)
  })
})

describe('a Google Sheet as a table', () => {
  it('types a column from the whole column, the way a CSV does', () => {
    const data = tabulateSheetValues([
      ['Branch', 'Revenue', 'Opened'],
      ['KL', 1200.5, '2024-01-04'],
      ['Penang', 900, '2024-02-11'],
    ])
    expect(data.fields).toEqual([
      { key: 'Branch', label: 'Branch', kind: 'dimension' },
      { key: 'Revenue', label: 'Revenue', kind: 'metric' },
      { key: 'Opened', label: 'Opened', kind: 'dimension' },
    ])
    expect(data.rows[0]).toEqual({ Branch: 'KL', Revenue: 1200.5, Opened: '2024-01-04' })
  })

  it('pads the short rows Sheets returns, so the last column exists for every row', () => {
    // Sheets trims trailing empty cells per row, so row 2 arrives with two cells.
    const data = tabulateSheetValues([
      ['a', 'b', 'c'],
      [1, 2, 3],
      [4, 5],
    ])
    expect(data.rows[1]).toEqual({ a: 4, b: 5, c: null })
  })

  it('pads the HEADER when a body row is wider than it', () => {
    const data = tabulateSheetValues([['a'], [1, 2]])
    expect(data.fields.map((f) => f.key)).toEqual(['a', 'column_2'])
    expect(data.rows[0]).toEqual({ a: 1, column_2: 2 })
  })

  it('refuses past the row ceiling instead of truncating', () => {
    const values = [['n'], ...Array.from({ length: 12 }, (_, i) => [i])]
    expect(() => tabulateSheetValues(values, 'Sheet1', 10)).toThrow(AppError)
    try {
      tabulateSheetValues(values, 'Sheet1', 10)
    } catch (err) {
      expect((err as AppError).code).toBe('dataset_too_large')
    }
  })

  it('says the tab name when the tab is empty', () => {
    expect(() => tabulateSheetValues([], 'Q3 orders')).toThrow(/Q3 orders/)
  })
})

describe('the source shape', () => {
  const base = {
    kind: 'google_drive' as const,
    connectorId: '11111111-1111-4111-8111-111111111111',
    fileId: '1AbC_dEfGh-123',
    fileName: 'Q3 orders',
  }

  it('accepts a file named by id, with the format left to the file', () => {
    const parsed = datasetSourceSchema.parse(base)
    expect(parsed).toMatchObject({ kind: 'google_drive', fileId: '1AbC_dEfGh-123' })
    expect((parsed as { format?: string }).format).toBeUndefined()
  })

  it('refuses anything that is not a Drive file id — a URL is not a file id', () => {
    for (const fileId of [
      'https://docs.google.com/spreadsheets/d/1AbC/edit',
      '../../../etc/passwd',
      '1AbC?alt=media',
      '1AbC/../2Def',
    ]) {
      expect(() => datasetSourceSchema.parse({ ...base, fileId })).toThrow()
    }
  })

  it('refuses a range that is not A1 notation', () => {
    expect(datasetSourceSchema.parse({ ...base, range: 'B2:H' })).toMatchObject({ range: 'B2:H' })
    expect(() => datasetSourceSchema.parse({ ...base, range: "A1'!x" })).toThrow()
  })

  it('has nowhere to put a credential', () => {
    const parsed = datasetSourceSchema.parse({ ...base, serviceAccountJson: keyFile() }) as Record<string, unknown>
    expect(parsed.serviceAccountJson).toBeUndefined()
  })

  it('is a whole dataset body without a sourceId, the way an upload is', () => {
    const parsed = createDatasetSchema.parse({ label: 'Q3 orders', source: base })
    expect(parsed.sourceId).toBeUndefined()
    expect(parsed.source).toMatchObject({ kind: 'google_drive' })
  })
})

describe('the connector', () => {
  it('keeps the key in the vault and the address it is shared with in config', () => {
    const spec = CONNECTOR_REGISTRY.google_drive!
    expect(spec.category).toBe('data')
    expect(spec.secretKeys).toEqual(['serviceAccountJson'])
    expect(spec.hasDriver).toBe(true)
    // clientEmail is the address a human has to share files TO; masking it
    // would hide the setup step.
    expect(spec.config.parse({ clientEmail: 'x@y.iam.gserviceaccount.com' })).toMatchObject({
      clientEmail: 'x@y.iam.gserviceaccount.com',
    })
  })
})
