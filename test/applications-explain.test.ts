import { describe, expect, it } from 'vitest'
import { scaleMemory } from '../src/modules/applications/autofix.js'
import { BUILTIN_FAILURE_RULES, fillCopy, firstCapture } from '../src/modules/applications/explain.rules.js'
import { simplify, type LogLine } from '../src/modules/applications/logs.js'

/**
 * PLAN_6 A3 acceptance — the failure catalog and simple-mode logs.
 *
 * These run without a database on purpose: the catalog is pure data and the
 * summarizer is pure text, so the thing a beginner actually reads is testable
 * without a deploy, a cluster or a queue. Route-level behaviour (persistence,
 * autofix) is covered by `applications.test.ts`'s harness.
 */

const lines = (...text: string[]): LogLine[] =>
  text.map((line, i) => ({ stream: 'stdout', line, t: new Date(1700000000000 + i).toISOString() }))

describe('failure catalog', () => {
  it('has unique causes and a fix sentence for every rule', () => {
    const causes = new Set<string>()
    for (const rule of BUILTIN_FAILURE_RULES) {
      expect(causes.has(rule.cause), `duplicate cause ${rule.cause}`).toBe(false)
      causes.add(rule.cause)
      expect(rule.copy.what.length).toBeGreaterThan(0)
      expect(rule.copy.fixText.length).toBeGreaterThan(0)
      // a rule that cannot compile would silently never fire
      expect(() => new RegExp(rule.matcher.pattern, rule.matcher.flags ?? '')).not.toThrow()
    }
  })

  it('only offers the bounded fix actions', () => {
    const allowed = new Set(['add_env_var', 'change_port', 'raise_memory', 'set_registry_credentials', 'retry'])
    for (const rule of BUILTIN_FAILURE_RULES) {
      if (rule.autofix) expect(allowed.has(rule.autofix.action)).toBe(true)
    }
  })

  it('reads a frozen install refusing a stale lockfile as that, not as a missing package', () => {
    const causeOf = (line: string): string | undefined =>
      [...BUILTIN_FAILURE_RULES]
        .sort((a, b) => b.priority - a.priority)
        .find((r) => new RegExp(r.matcher.pattern, r.matcher.flags ?? '').test(line))?.cause
    for (const line of [
      'npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.',
      ' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json',
      'error Your lockfile needs to be updated, but yarn was run with `--frozen-lockfile`.',
      'error: lockfile had changes, but lockfile is frozen',
    ]) {
      expect(causeOf(line), line).toBe('lockfile_out_of_sync')
    }
  })

  it('fills copy from whichever alternation branch captured', () => {
    const match = 'DATABASE_URL is not defined'.match(
      new RegExp(BUILTIN_FAILURE_RULES.find((r) => r.cause === 'missing_env_var')!.matcher.pattern, 'i'),
    )
    expect(firstCapture(match)).toBe('DATABASE_URL')
    expect(fillCopy('Add $1 to this environment.', match)).toBe('Add DATABASE_URL to this environment.')
  })
})

describe('simple mode (§15)', () => {
  it('names the missing environment variable', () => {
    const out = simplify(
      lines('npm start', 'Error: DATABASE_URL is not defined', '    at Object.<anonymous> (/app/db.js:4:11)'),
      { status: 'failed', source: 'deployment' },
    )
    expect(out.cause).toBe('missing_env_var')
    expect(out.sentences[0]).toContain('DATABASE_URL')
    expect(out.sentences.join(' ')).not.toMatch(/at Object/)
  })

  it('reads a database refusal as a database problem, not a stack trace', () => {
    const out = simplify(
      lines('org.postgresql.util.PSQLException: Connection refused', 'FATAL: startup failed'),
      { status: 'failed' },
    )
    expect(out.cause).toBe('db_connection_refused')
    expect(out.sentences[0]).toBe('Database connection failed. The database server rejected the connection.')
  })

  it('recognises OOM kills and image pull failures', () => {
    expect(simplify(lines('container was OOMKilled'), { status: 'failed' }).cause).toBe('oom_killed')
    expect(simplify(lines('Failed to pull image: ImagePullBackOff'), { status: 'failed' }).cause).toBe(
      'image_pull_failed',
    )
  })

  it('reads a JVM build and boot the way it reads a Node one', () => {
    const cause = (ctx: Parameters<typeof simplify>[1], ...text: string[]) => simplify(lines(...text), ctx).cause
    const building = { status: 'failed', phase: 'building' }
    expect(cause(building, '[ERROR] COMPILATION ERROR :', '[ERROR] /src/App.java:[12,5] cannot find symbol')).toBe(
      'java_compile_failed',
    )
    expect(cause(building, "Execution failed for task ':api:compileJava'.")).toBe('java_compile_failed')
    expect(cause(building, '[ERROR] Fatal error compiling: error: release version 21 not supported')).toBe(
      'java_version_mismatch',
    )
    expect(cause(building, 'sh: 1: mvn: not found')).toBe('build_tool_missing')
    expect(cause(building, 'sh: 1: ./mvnw: Permission denied')).toBe('build_tool_missing')
    expect(cause(building, 'Could not resolve all files for configuration :runtimeClasspath')).toBe(
      'java_dependency_resolve_failed',
    )
    expect(cause({ status: 'failed', phase: 'testing' }, '[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0')).toBe(
      'java_test_failed',
    )
    // a green suite prints the same line with zeroes and must not read as a failure
    expect(cause({ status: 'failed', phase: 'testing' }, '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0')).toBeNull()
    const deployed = { status: 'failed', source: 'deployment' as const }
    expect(cause(deployed, 'no main manifest attribute, in target/orders-1.0.jar')).toBe('java_jar_not_runnable')
    expect(cause(deployed, 'Exception in thread "main" java.lang.OutOfMemoryError: Java heap space')).toBe(
      'java_heap_exhausted',
    )
    // out of heap in the BUILD is the job's limit — doubling the service's would fix nothing
    expect(cause({ ...building, source: 'pipeline' }, 'java.lang.OutOfMemoryError: Java heap space')).not.toBe(
      'java_heap_exhausted',
    )
  })

  it('names a corrupted Docker layer cache on the build host', () => {
    // the exact tail of Juara Cs Chatbot builds #78–#82 (2026-11-19)
    const tail = lines(
      'layer cache: from registry.example/juarads2/juara-cs-chatbot:buildcache',
      'Step 1/8 : FROM node:20-slim',
      '---> 2cf067cfed83',
      'Step 2/8 : WORKDIR /app',
      'step failed: failed to restore cached image from "sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0" to sha256:dfeecd6245f2dcf4dcdd280e51c030e8ba6aa4dd69b44b85990c7629428ed292: failed to create cache image: failed to created cached image: creating image moby-dangling@sha256:9873da468b6fc6b91ee7799e92a10bf28ddf27a5408cf2b23007df6b9f555373 failed because it already exists, but failed to resolve',
    )
    expect(simplify(tail, { status: 'failed', phase: 'building' }).cause).toBe('docker_layer_cache_corrupt')
    // a runtime crash that merely mentions "already exists" is not this
    expect(
      simplify(lines('Error: relation "users" already exists'), { status: 'failed', phase: 'running' }).cause,
    ).not.toBe('docker_layer_cache_corrupt')
  })

  it('prefers the specific cause when a generic one also matches', () => {
    // "no space left on device" during a build would also match nothing else,
    // but the registry line below must not steal it
    const out = simplify(lines('write /var/lib/docker: no space left on device', 'build failed'), {
      status: 'failed',
      phase: 'building',
    })
    expect(out.cause).toBe('disk_full')
  })

  it('degrades honestly when nothing matches', () => {
    const out = simplify(lines('weird internal thing exploded', 'Error: boom'), {
      status: 'failed',
      phase: 'building',
    })
    expect(out.cause).toBeNull()
    expect(out.sentences[0]).toBe('The application failed during the build.')
    // no invented cause, but the evidence is carried through
    expect(out.evidence.join(' ')).toContain('boom')
  })

  it('says so plainly when the deploy worked', () => {
    const out = simplify(lines('rollout complete: shop (2 available)'), { status: 'healthy' })
    expect(out.cause).toBeNull()
    expect(out.sentences[0]).toContain('running')
  })

  it('never returns more than three sentences', () => {
    const out = simplify(lines('Error: DATABASE_URL is not defined'), { status: 'failed' })
    expect(out.sentences.length).toBeLessThanOrEqual(3)
  })
})

describe('autofix arithmetic', () => {
  it('doubles a k8s memory quantity, keeping the unit', () => {
    expect(scaleMemory('512Mi', 2)).toBe('1024Mi')
    expect(scaleMemory('1Gi', 2)).toBe('2Gi')
    expect(scaleMemory('1.5Gi', 2)).toBe('3Gi')
    expect(scaleMemory('nonsense', 2)).toBe('nonsense')
  })
})
