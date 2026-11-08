import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createGzip } from 'node:zlib'
import { promisify } from 'node:util'
import { createLocalJWKSet, jwtVerify } from 'jose'
import * as tarStream from 'tar-stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pipelineToYaml, readPipelineSource } from '../src/modules/applications/pipeline-source.js'
import { closeDb } from '../src/db/index.js'
import { discoveryDocument, jwks, mintOidcToken, oidcIssuer, oidcRefusal, oidcSubject } from '../src/modules/pipelines/oidc.js'
import { buildPlacedProgram, envFile, parsePlacedOutput, placementHash, type PlacedStep } from '../src/modules/pipelines/placement.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'

/**
 * docs/CI_GAPS.md phase 4 — G10 runner placement, G11 OIDC.
 * The host program is not only inspected: it is RUN, under bash, against a local
 * HTTP server standing in for object storage — the checkout, env file, retries,
 * conditions and markers are exercised the way a Fleet Agent host would.
 */

const run = promisify(execFile)

describe('G11 — subject and refusal', () => {
  it.each([
    [{ trigger: 'push', ref: 'main', environment: null }, 'repo:acme/web:ref:refs/heads/main'],
    [{ trigger: 'push', ref: 'main', environment: 'production' }, 'repo:acme/web:environment:production'],
    [{ trigger: 'tag', ref: 'v1.2.0', environment: null }, 'repo:acme/web:ref:refs/tags/v1.2.0'],
    [{ trigger: 'pr', ref: 'feature', environment: 'production' }, 'repo:acme/web:pull_request'],
  ])('%j → %s', (input, sub) => {
    expect(oidcSubject({ repo: 'acme/web', ...input })).toBe(sub)
  })

  it('never hands a token to a pull request that may come from a fork', () => {
    expect(oidcRefusal({ trigger: 'pr', commit: { fork: true } })).toMatch(/fork/)
    expect(oidcRefusal({ trigger: 'pr', commit: {} })).toMatch(/may come from a fork/)
    expect(oidcRefusal({ trigger: 'pr', commit: { fork: false } })).toBeNull()
    expect(oidcRefusal({ trigger: 'push', commit: null })).toBeNull()
  })
})

describe('G11 — a token a cloud can verify', () => {
  afterAll(async () => closeDb())

  it('signs RS256 with a key the JWKS publishes, under the discovery document\'s issuer', async () => {
    const { token, claims } = await mintOidcToken({
      repo: 'acme/web',
      ref: 'main',
      trigger: 'push',
      environment: 'production',
      audience: ['sts.amazonaws.com'],
      sha: 'abc1234',
      workspaceId: '00000000-0000-0000-0000-000000000001',
      projectId: '00000000-0000-0000-0000-000000000002',
      runId: '00000000-0000-0000-0000-000000000003',
      runNumber: 7,
      jobId: 'deploy',
      ttlSeconds: 120,
    })
    const doc = discoveryDocument()
    expect(doc.issuer).toBe(oidcIssuer())
    expect(doc.jwks_uri).toBe(`${oidcIssuer()}/jwks`)
    const set = createLocalJWKSet(await jwks())
    const { payload, protectedHeader } = await jwtVerify(token, set, { issuer: doc.issuer, audience: 'sts.amazonaws.com' })
    expect(protectedHeader.alg).toBe('RS256')
    expect(payload).toMatchObject({ sub: 'repo:acme/web:environment:production', ref: 'refs/heads/main', run_number: '7', job_id: 'deploy' })
    expect(claims.environment).toBe('production')
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(120)
  })
})

describe('G11 / G10 — in the definition', () => {
  it('reads GitHub\'s `permissions: id-token: write` as asking for a token', () => {
    const def = normalizePipelineDef({ jobs: { d: { permissions: { 'id-token': 'write' }, steps: [{ run: 'aws sts get-caller-identity' }] } } })
    expect(def.jobs[0]!.oidc).toBe(true)
  })

  it('refuses a role that is not an IAM role ARN', () => {
    expect(() => normalizePipelineDef({ jobs: { d: { oidc: { awsRoleArn: 'admin' }, steps: [{ run: 'x' }] } } })).toThrow(/IAM role ARN/)
  })

  it('takes `runs-on: [self-hosted, gpu]` as the bare host, and the object form as a container', () => {
    const gh = normalizePipelineDef({ jobs: { t: { 'runs-on': ['self-hosted', 'gpu'], steps: [{ run: 'nvidia-smi' }] } } })
    expect(gh.jobs[0]!.placement).toEqual({ label: 'gpu', container: false })
    const obj = normalizePipelineDef({ jobs: { t: { runsOn: { image: 'cuda-12', on: { label: 'gpu' }, gpus: 'all' }, steps: [{ run: 'x' }] } } })
    expect(obj.jobs[0]).toMatchObject({ runsOn: 'cuda-12', placement: { label: 'gpu', container: true, gpus: 'all' } })
    expect(normalizePipelineDef({ jobs: { t: { 'runs-on': 'node-20', steps: [{ run: 'x' }] } } }).jobs[0]!.placement).toBeUndefined()
  })

  it('refuses what a host cannot do', () => {
    const placed = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
      jobs: { t: { placement: { label: 'arm' }, steps, ...extra } },
    })
    expect(() => normalizePipelineDef(placed([{ uses: 'deploy' }]))).toThrow(/runs shell and/)
    expect(() => normalizePipelineDef(placed([{ uses: 'docker-push', with: { tags: 'x' } }]))).toThrow(/runs shell and/)
    expect(() => normalizePipelineDef(placed([{ uses: 'test-report' }]))).toThrow(/runs shell and/)
    expect(() => normalizePipelineDef(placed([{ run: 'x' }], { services: [{ id: 'db', image: 'postgres' }] }))).toThrow(/sidecar/)
    expect(() => normalizePipelineDef(placed([{ run: 'x' }], { persist: ['dist'] }))).toThrow(/persist or attach/)
    expect(() => normalizePipelineDef({ jobs: { t: { placement: { label: 'a', node: 'b' }, steps: [{ run: 'x' }] } } })).toThrow(/not both/)
    expect(() => normalizePipelineDef({ jobs: { t: { placement: { label: 'a', container: false, gpus: 'all' }, steps: [{ run: 'x' }] } } })).toThrow(/gpus/)
  })

  it('round-trips, and an approval hash moves when what runs moves', () => {
    const def = normalizePipelineDef({ jobs: { t: { placement: { label: 'arm' }, oidc: true, steps: [{ uses: 'checkout' }, { run: 'make' }] } } })
    expect(readPipelineSource(pipelineToYaml(def)).definition).toEqual(def)
    const job = def.jobs[0]!
    expect(placementHash(job)).toBe(placementHash({ ...job }))
    expect(placementHash({ ...job, steps: [...job.steps, { run: 'rm -rf /', always: false, continueOnError: false }] })).not.toBe(placementHash(job))
    expect(placementHash({ ...job, placement: { ...job.placement!, label: 'x86' } })).not.toBe(placementHash(job))
  })
})

describe('G10 — the host program, run for real', () => {
  let server: Server
  let base = ''
  const served: Record<string, Buffer> = {}

  beforeAll(async () => {
    // a provider-style archive: everything under one top-level folder
    const pack = tarStream.pack()
    pack.entry({ name: 'acme-web-abc1234/hello.txt' }, 'hello from the checkout\n')
    pack.finalize()
    const chunks: Buffer[] = []
    await new Promise<void>((resolve) => {
      pack.pipe(createGzip()).on('data', (c: Buffer) => chunks.push(c)).on('end', resolve)
    })
    served['/source'] = Buffer.concat(chunks)
    served['/env'] = Buffer.from(envFile({ GREETING: "it's live", IBRAHIM_SHA: 'abc1234' }))
    server = createServer((req, res) => {
      const body = served[req.url ?? '']
      res.statusCode = body ? 200 : 404
      res.end(body ?? 'missing')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const step = (over: Partial<PlacedStep> & Pick<PlacedStep, 'index' | 'kind'>): PlacedStep => ({
    name: `s${over.index}`,
    script: '',
    env: {},
    runIfOk: true,
    runIfFailed: false,
    tolerate: false,
    attempts: 1,
    backoffSeconds: 0,
    ...over,
  })

  it('checks out, sources the env, honours tolerate / retry / always, and reports each step', async () => {
    const program = buildPlacedProgram({
      runId: 'run-1234-abcd',
      jobId: 'build',
      image: null,
      sourceUrl: `${base}/source`,
      envUrl: `${base}/env`,
      envNames: ['GREETING', 'IBRAHIM_SHA'],
      steps: [
        step({ index: 0, kind: 'checkout' }),
        step({ index: 1, kind: 'shell', script: 'cat hello.txt && echo "$GREETING $STEP_VAR"', env: { STEP_VAR: 'x' } }),
        step({ index: 2, kind: 'shell', script: 'echo flaky; exit 3', tolerate: true }),
        step({ index: 3, kind: 'shell', script: 'exit 1', attempts: 2 }),
        step({ index: 4, kind: 'shell', script: 'echo never' }),
        step({ index: 5, kind: 'shell', script: 'echo cleanup', runIfFailed: true }),
      ],
    })
    const out = await run('bash', ['-c', program]).catch((err: { stdout: string; code: number }) => err)
    const outcome = parsePlacedOutput(out.stdout)
    expect(outcome.fatal).toBeNull()
    expect([...outcome.steps.entries()]).toEqual([
      [0, { status: 'success', exitCode: 0, attempts: 1 }],
      [1, { status: 'success', exitCode: 0, attempts: 1 }],
      [2, { status: 'error', exitCode: 3, attempts: 1 }],
      [3, { status: 'error', exitCode: 1, attempts: 2 }],
      [4, { status: 'skipped' }],
      [5, { status: 'success', exitCode: 0, attempts: 1 }],
    ])
    expect(outcome.lines).toContainEqual({ step: 1, text: 'hello from the checkout' })
    expect(outcome.lines).toContainEqual({ step: 1, text: "it's live x" })
    expect(outcome.lines).toContainEqual({ step: 5, text: 'cleanup' })
    expect((out as { code?: number }).code).toBe(1)
  }, 20_000)

  it('stops with a named reason when the environment cannot be fetched', async () => {
    const program = buildPlacedProgram({
      runId: 'r',
      jobId: 'j',
      image: null,
      sourceUrl: '',
      envUrl: `${base}/nope`,
      envNames: [],
      steps: [step({ index: 0, kind: 'shell', script: 'echo hi' })],
    })
    const out = await run('bash', ['-c', program]).catch((err: { stdout: string }) => err)
    expect(parsePlacedOutput(out.stdout).fatal).toMatch(/could not fetch the job environment/)
  }, 20_000)
})
