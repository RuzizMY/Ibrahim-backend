import { describe, expect, it } from 'vitest'
import { supabasePgParams, supabaseProjectRef } from '../src/modules/data-sources/drivers.js'
import { CONNECTOR_REGISTRY, SQL_SOURCE_TYPES, sqlDialectOf } from '../src/modules/data-sources/registry.js'

/**
 * Supabase as a SQL data source.
 *
 * Supabase is Postgres, so the claim under test is that nothing here is a second
 * driver: the connector resolves to postgres connection parameters and to the
 * `postgresql` dialect, and every SQL gate in the platform reads one map to
 * learn that. The parameter resolution is the part with real judgement in it —
 * which of three credential shapes wins, where the host comes from when nobody
 * typed one, and the one case where prepared statements have to be turned off.
 *
 * Pure unit test: no Postgres, no Redis, no socket.
 */

const REF = 'abcdefghijklmnopqrst'
const PROJECT_URL = `https://${REF}.supabase.co`

describe('supabase is a SQL source, not a second engine', () => {
  it('compiles as postgresql, and is in the one list every SQL gate reads', () => {
    expect(sqlDialectOf('supabase')).toBe('postgresql')
    expect(SQL_SOURCE_TYPES).toContain('supabase')
    expect(sqlDialectOf('elasticsearch')).toBeNull()
    expect(sqlDialectOf('mysql')).toBe('mysql')
  })

  it('has a driver, and keeps its keys out of config', () => {
    const spec = CONNECTOR_REGISTRY.supabase!
    expect(spec.hasDriver).toBe(true)
    expect(spec.secretKeys).toEqual(expect.arrayContaining(['anonKey', 'serviceRoleKey', 'databaseUrl', 'password']))
    // the non-secret half is what the settings form sends; `.strict()` rejects the rest
    const parsed = spec.config.parse({ projectUrl: PROJECT_URL })
    expect(parsed).toEqual({ projectUrl: PROJECT_URL, host: '', port: '5432', database: 'postgres', username: '', sslMode: 'require' })
    expect(() => spec.config.parse({ projectUrl: PROJECT_URL, password: 'hunter2' })).toThrow()
  })
})

describe('project ref', () => {
  it('reads the ref off a Supabase-hosted URL', () => {
    expect(supabaseProjectRef(PROJECT_URL)).toBe(REF)
    expect(supabaseProjectRef(`${PROJECT_URL}/`)).toBe(REF)
  })

  it('has no ref for a self-hosted or malformed URL', () => {
    expect(supabaseProjectRef('https://supabase.example.com')).toBeNull()
    expect(supabaseProjectRef('not a url')).toBeNull()
  })
})

describe('connectionMode decides which credential is read', () => {
  const both = { databaseUrl: `postgresql://postgres.${REF}:urlpw@aws-1-eu-west-2.pooler.supabase.com:5432/postgres`, password: 'fieldpw' }

  it('reads the connection string when the toggle says url, whatever else is stored', () => {
    const p = supabasePgParams({ projectUrl: PROJECT_URL, connectionMode: 'url', host: 'typed.example.com', sslMode: 'require' }, both)
    expect(p.host).toBe('aws-1-eu-west-2.pooler.supabase.com')
    expect(p.password).toBe('urlpw')
  })

  it('ignores a stored connection string entirely when the toggle says fields', () => {
    // the hazard the toggle exists for: a URL left in the vault from an earlier
    // attempt must not outrank the host being edited now
    const p = supabasePgParams(
      { projectUrl: PROJECT_URL, connectionMode: 'fields', host: '10.0.0.7', port: '5432', database: 'postgres', username: 'postgres', sslMode: 'disable' },
      both,
    )
    expect(p.host).toBe('10.0.0.7')
    expect(p.password).toBe('fieldpw')
    expect(p.sslMode).toBe('disable')
  })

  it('says so rather than falling back when the named credential is not there', () => {
    expect(() => supabasePgParams({ projectUrl: PROJECT_URL, connectionMode: 'url' }, { password: 'fieldpw' })).toThrow(
      /set to connect with a connection string/,
    )
    expect(() => supabasePgParams({ projectUrl: PROJECT_URL, connectionMode: 'fields' }, { databaseUrl: both.databaseUrl })).toThrow(
      /needs the database password/,
    )
  })

  it('absent, reads whichever is stored — no source configured before the toggle moves', () => {
    expect(supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: both.databaseUrl }).password).toBe('urlpw')
    expect(supabasePgParams({ projectUrl: PROJECT_URL }, { password: 'fieldpw' }).password).toBe('fieldpw')
  })
})

describe('connection parameters', () => {
  it('derives the direct host from the project ref when nobody typed one', () => {
    const p = supabasePgParams({ projectUrl: PROJECT_URL, port: '5432', database: 'postgres', username: '', host: '', sslMode: 'require' }, { password: 'hunter2' })
    expect(p).toMatchObject({ host: `db.${REF}.supabase.co`, port: 5432, database: 'postgres', username: 'postgres', password: 'hunter2', sslMode: 'require', prepare: true })
  })

  it('names the pooler user `postgres.<ref>` when the host is a pooler', () => {
    const p = supabasePgParams(
      { projectUrl: PROJECT_URL, host: 'aws-1-ap-southeast-1.pooler.supabase.com', port: '5432', database: 'postgres', username: '', sslMode: 'require' },
      { password: 'hunter2' },
    )
    expect(p.username).toBe(`postgres.${REF}`)
  })

  it('leaves an explicitly typed username alone', () => {
    const p = supabasePgParams(
      { projectUrl: PROJECT_URL, host: 'aws-1-ap-southeast-1.pooler.supabase.com', port: '5432', database: 'postgres', username: 'reader', sslMode: 'require' },
      { password: 'hunter2' },
    )
    expect(p.username).toBe('reader')
  })

  it('completes a bare `postgres` on a pooler host — as written it cannot work', () => {
    // Supavisor reads the tenant from the username and answers a bare name with
    // "Tenant or user not found", so this is repairing an impossible value
    const pooled = { projectUrl: PROJECT_URL, host: 'aws-1-ap-southeast-1.pooler.supabase.com', port: '5432', sslMode: 'require' }
    expect(supabasePgParams({ ...pooled, username: 'postgres' }, { password: 'pw' }).username).toBe(`postgres.${REF}`)
    // …and the same repair on a hand-edited connection string
    expect(
      supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: 'postgresql://postgres:pw@aws-1-eu-west-2.pooler.supabase.com:5432/postgres' }).username,
    ).toBe(`postgres.${REF}`)
  })

  it('leaves `postgres` alone on a direct host, where it is correct', () => {
    const p = supabasePgParams({ projectUrl: PROJECT_URL, username: 'postgres' }, { password: 'pw' })
    expect(p.host).toBe(`db.${REF}.supabase.co`)
    expect(p.username).toBe('postgres')
  })

  it('cannot invent a tenant for a self-hosted pooler, and does not try', () => {
    const p = supabasePgParams(
      { projectUrl: 'http://10.0.0.7:8000', host: '10.0.0.7', port: '6543', username: 'postgres', sslMode: 'disable' },
      { password: 'pw' },
    )
    expect(p.username).toBe('postgres')
  })

  it('stops preparing statements on the transaction pooler, and keeps preparing in session mode', () => {
    const base = { projectUrl: PROJECT_URL, host: 'aws-1-ap-southeast-1.pooler.supabase.com', database: 'postgres', username: '', sslMode: 'require' }
    expect(supabasePgParams({ ...base, port: '6543' }, { password: 'hunter2' }).prepare).toBe(false)
    expect(supabasePgParams({ ...base, port: '5432' }, { password: 'hunter2' }).prepare).toBe(true)
  })

  it('prefers the connection string, which is the only shape carrying a region', () => {
    const p = supabasePgParams(
      { projectUrl: PROJECT_URL, host: 'ignored.example.com', port: '5432', database: 'ignored', username: 'ignored', sslMode: 'disable' },
      { databaseUrl: `postgresql://postgres.${REF}:p%40ss%3Aword@aws-1-eu-west-2.pooler.supabase.com:6543/postgres?sslmode=require`, password: 'unused' },
    )
    expect(p).toEqual({
      host: 'aws-1-eu-west-2.pooler.supabase.com',
      port: 6543,
      database: 'postgres',
      username: `postgres.${REF}`,
      password: 'p@ss:word', // percent-encoded in the URL, decoded for the driver
      sslMode: 'require',
      prepare: false,
    })
  })

  it("lets the form's SSL Mode decide when the connection string does not say — a self-hosted stack has no TLS", () => {
    const url = `postgresql://postgres:pw@10.0.0.7:5432/postgres`
    // the dropdown is the only control a self-hosted operator has, and a pasted
    // URI must not silently overrule it
    expect(supabasePgParams({ projectUrl: 'http://10.0.0.7:8000', sslMode: 'disable' }, { databaseUrl: url }).sslMode).toBe('disable')
    expect(supabasePgParams({ projectUrl: 'http://10.0.0.7:8000', sslMode: 'require' }, { databaseUrl: url }).sslMode).toBe('require')
    // an explicit param in the URI still wins over the form
    expect(
      supabasePgParams({ projectUrl: 'http://10.0.0.7:8000', sslMode: 'require' }, { databaseUrl: `${url}?sslmode=disable` }).sslMode,
    ).toBe('disable')
    // nothing said anywhere: encrypt
    expect(supabasePgParams({ projectUrl: 'http://10.0.0.7:8000' }, { databaseUrl: url }).sslMode).toBe('require')
  })

  it('connects a self-hosted stack by host, with no project ref to derive from', () => {
    const p = supabasePgParams(
      { projectUrl: 'http://10.0.0.7:8000', host: '10.0.0.7', port: '5432', database: 'postgres', username: 'postgres', sslMode: 'disable' },
      { password: 'hunter2' },
    )
    expect(p).toMatchObject({ host: '10.0.0.7', port: 5432, username: 'postgres', sslMode: 'disable', prepare: true })
  })

  it('treats sslmode=no-verify as require — postgres-js encrypts without validating the chain either way', () => {
    const p = supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres?sslmode=no-verify` })
    expect(p.sslMode).toBe('require')
  })

  it('refuses the placeholder Supabase prints, instead of authenticating as it', () => {
    expect(() =>
      supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: `postgresql://postgres.${REF}:[YOUR-PASSWORD]@aws-1-eu-west-2.pooler.supabase.com:6543/postgres` }),
    ).toThrow(/\[YOUR-PASSWORD\] placeholder/)
    expect(() =>
      supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: `postgresql://postgres@db.${REF}.supabase.co:5432/postgres` }),
    ).toThrow(/no password/)
  })

  it('refuses a connection string that is not postgres', () => {
    expect(() => supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: 'https://db.example.com/postgres' })).toThrow(/postgres:\/\//)
    expect(() => supabasePgParams({ projectUrl: PROJECT_URL }, { databaseUrl: 'nonsense' })).toThrow(/not a URL/)
  })

  it('says what is missing rather than dialling an empty host', () => {
    expect(() => supabasePgParams({ projectUrl: 'https://supabase.example.com' }, { password: 'hunter2' })).toThrow(/cannot be derived/)
    expect(() => supabasePgParams({ projectUrl: PROJECT_URL }, {})).toThrow(/needs the database password/)
  })
})
