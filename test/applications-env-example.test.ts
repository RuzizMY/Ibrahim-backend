import { describe, expect, it } from 'vitest'
import { parseEnvExampleKeys, readEnvExample } from '../src/modules/applications/env-example.js'

describe('env example → variable names', () => {
  it('reads names only, in file order, skipping comments and duplicates', () => {
    const { keys, truncated } = parseEnvExampleKeys(
      [
        '﻿# database',
        'DATABASE_URL=postgres://user:pass@localhost/db',
        'export NEXT_PUBLIC_API_URL="http://localhost:8000"',
        '',
        'PORT = 3000',
        'PORT=4000',
        '1BAD=x',
        'not a line',
      ].join('\n'),
    )
    expect(keys.map((k) => k.key)).toEqual(['DATABASE_URL', 'NEXT_PUBLIC_API_URL', 'PORT'])
    expect(truncated).toBe(false)
    // never a value anywhere in the answer
    expect(JSON.stringify(keys)).not.toContain('localhost')
  })

  it('flags credential-looking names as secrets', () => {
    const { keys } = parseEnvExampleKeys('STRIPE_SECRET_KEY=\nGITHUB_TOKEN=\nAPP_NAME=\nDB_PASSWORD=\n')
    expect(Object.fromEntries(keys.map((k) => [k.key, k.secret]))).toEqual({
      STRIPE_SECRET_KEY: true,
      GITHUB_TOKEN: true,
      APP_NAME: false,
      DB_PASSWORD: true,
    })
  })

  it('does not read a line inside a multi-line quoted value as a key', () => {
    const { keys } = parseEnvExampleKeys('PRIVATE_KEY="-----BEGIN\nFAKE=1\n-----END"\nAFTER=1\n')
    expect(keys.map((k) => k.key)).toEqual(['PRIVATE_KEY', 'AFTER'])
  })

  it('takes the first example file present and ignores an empty one', () => {
    const files = new Map<string, string | null>([
      ['.env.example', '# nothing here\n'],
      ['.env.sample', 'A=1\n'],
      ['.env.template', 'B=1\n'],
    ])
    expect(readEnvExample(files)).toEqual({ file: '.env.sample', keys: [{ key: 'A', secret: false }], truncated: false })
    expect(readEnvExample(new Map())).toBeNull()
  })

  it('caps a very long file and says so', () => {
    const text = Array.from({ length: 250 }, (_, i) => `K${i}=`).join('\n')
    const { keys, truncated } = parseEnvExampleKeys(text)
    expect(keys).toHaveLength(200)
    expect(truncated).toBe(true)
  })
})
