import { describe, expect, it } from 'vitest'
import { LIBRARY_STARTERS, findStarter, serializeStarter } from '../src/modules/pipelines/library-starters.js'
import {
  LIBRARY_NAME_RE,
  checkVersionBody,
  expandWithVersions,
  libraryVersionBodySchema,
  versionFromSource,
  type ResolvedVersion,
} from '../src/modules/pipelines/library.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'

/**
 * docs/CI_GAPS.md G8 — the starter library. A starter that does not publish is a
 * button that answers "invalid_library_item" to somebody on their first day, so
 * every one is put through the same write-time checks a hand-written item is,
 * and then pinned by a pipeline and expanded the way a build would.
 */

describe('library starters', () => {
  it('have unique ids and names that are valid library names', () => {
    expect(new Set(LIBRARY_STARTERS.map((s) => s.id)).size).toBe(LIBRARY_STARTERS.length)
    expect(new Set(LIBRARY_STARTERS.map((s) => s.name)).size).toBe(LIBRARY_STARTERS.length)
    for (const s of LIBRARY_STARTERS) expect(s.name).toMatch(LIBRARY_NAME_RE)
  })

  for (const starter of LIBRARY_STARTERS) {
    it(`${starter.id} publishes and expands inside a pipeline`, () => {
      const body = libraryVersionBodySchema.parse({ ...versionFromSource(starter.source), changelog: '' })
      expect(() => checkVersionBody(starter.kind, body)).not.toThrow()

      // pinned with its defaults, filling only what has no default
      const required = Object.fromEntries(
        body.inputs.filter((i) => i.default === undefined).map((i) => [i.name, i.type === 'number' ? 1 : i.type === 'boolean' ? true : 'reports/*.xml']),
      )
      const ref = `ws/${starter.name}@1`
      const def = normalizePipelineDef({
        jobs:
          starter.kind === 'step'
            ? { build: { steps: [{ uses: 'checkout' }, { uses: ref, with: required }] } }
            : { test: { uses: ref, with: required } },
      })
      const version: ResolvedVersion = { kind: starter.kind, inputs: body.inputs, definition: body.definition }
      const out = normalizePipelineDef(expandWithVersions(def, new Map([[ref, version]])) as never)
      const steps = out.jobs[0]!.steps
      expect(steps.length).toBeGreaterThan(starter.kind === 'step' ? 1 : 0)
      // every placeholder was filled — nothing reaches a build as `${{ inputs.x }}`
      expect(JSON.stringify(out)).not.toMatch(/inputs\./)
    })
  }

  it('fills the defaults a newcomer would not think to change', () => {
    const def = normalizePipelineDef({ jobs: { t: { uses: 'ws/node-test-job@1' } } })
    const body = versionFromSource(findStarter('node-test-job').source)
    const out = expandWithVersions(def, new Map([['ws/node-test-job@1', { kind: 'job', ...body } as ResolvedVersion]]))
    expect(out.jobs[0]).toMatchObject({ runsOn: 'node-20' })
    expect(out.jobs[0]!.steps.map((s) => s.run ?? s.uses)).toEqual(['checkout', 'cd . && npm ci', 'cd . && npm test'])
  })

  it('serializes inputs for the form and says which are already in the workspace', () => {
    const s = serializeStarter(findStarter('test-results'), new Set(['test-results']))
    expect(s).toMatchObject({ installed: true, kind: 'step' })
    expect(s.inputs).toEqual([expect.objectContaining({ name: 'path', required: true })])
    expect(() => findStarter('nope')).toThrow()
  })
})
