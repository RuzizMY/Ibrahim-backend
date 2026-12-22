import { describe, expect, it } from 'vitest'
import {
  DEP_CACHE_DIR,
  DEP_CACHE_SEED_DIR,
  DEP_CACHE_SEED_PATHS,
  dependencyCache,
  runsAsRoot,
} from '../src/modules/pipelines/dockerhost.js'

describe('dependency cache', () => {
  it('gives a project its own volume and points every package manager at it', () => {
    const cache = dependencyCache('p-1', 'push', '')
    expect(cache.binds).toEqual([`ibrahim-deps-p-1:${DEP_CACHE_DIR}`])
    expect(cache.env).toContain(`MAVEN_OPTS=-Dmaven.repo.local=${DEP_CACHE_DIR}/m2/repository`)
    expect(cache.env).toContain(`GRADLE_USER_HOME=${DEP_CACHE_DIR}/gradle`)
    expect(cache.env).toContain(`npm_config_cache=${DEP_CACHE_DIR}/npm`)
    expect(cache.env).toContain(`GOMODCACHE=${DEP_CACHE_DIR}/go/mod`)
    expect(cache.env).toContain(`XDG_CACHE_HOME=${DEP_CACHE_DIR}/xdg`)
    // moving CARGO_HOME takes the rust image's toolchain proxies off the PATH
    expect(cache.env.some((e) => e.startsWith('CARGO_HOME='))).toBe(false)
    expect(cache.prepare).toBeNull()
    expect(dependencyCache('p-2', 'push', '').binds).not.toEqual(cache.binds)
  })

  it('gives a pull request a read-only copy, so unreviewed code cannot leave a jar for a release build', () => {
    const cache = dependencyCache('p-1', 'pr', '')
    expect(cache.binds).toEqual([`ibrahim-deps-p-1:${DEP_CACHE_SEED_DIR}:ro`])
    // the tools still point at the container's own, throwaway, folder
    expect(cache.env).toContain(`npm_config_cache=${DEP_CACHE_DIR}/npm`)
    for (const path of DEP_CACHE_SEED_PATHS) expect(cache.prepare).toContain(`${DEP_CACHE_SEED_DIR}/${path}`)
  })

  it('never copies a tool home into a pull request — that is where credentials live', () => {
    const { prepare } = dependencyCache('p-1', 'pr', '')
    // gradle.properties sits in gradle/, settings.xml in m2/ — only their download subfolders cross over
    expect(prepare).not.toMatch(new RegExp(`${DEP_CACHE_SEED_DIR}/gradle(\\s|$)`))
    expect(prepare).not.toMatch(new RegExp(`${DEP_CACHE_SEED_DIR}/m2(\\s|$)`))
    expect(DEP_CACHE_SEED_PATHS).not.toContain('gradle')
    expect(DEP_CACHE_SEED_PATHS).not.toContain('m2')
  })

  it('is not mounted at all for a build without cache — other builds may be using it', () => {
    const cache = dependencyCache('p-1', 'push', '', { noCache: true })
    expect(cache.binds).toEqual([])
    expect(cache.env).toEqual([])
    expect(cache.prepare).toBeNull()
    expect(cache.describe).toMatch(/without cache/)
  })

  it('turns itself off for an image that does not run as root', () => {
    const cache = dependencyCache('p-1', 'push', 'node')
    expect(cache.binds).toEqual([])
    expect(cache.env).toEqual([])
    expect(cache.describe).toContain('runs as node')
    expect(runsAsRoot('')).toBe(true)
    expect(runsAsRoot('0:0')).toBe(true)
    expect(runsAsRoot('root')).toBe(true)
    expect(runsAsRoot('1000')).toBe(false)
  })
})

describe('built-in steps on a JVM workspace', () => {
  it('builds and tests with the wrapper, the tool, or npm as before', async () => {
    const { builtinScript } = await import('../src/modules/pipelines/runner.js')
    const step = (uses: string, w?: Record<string, unknown>) => builtinScript({ uses, with: w } as never)
    expect(step('build')).toContain('if [ -f package.json ]; then npm run build;')
    expect(step('build')).toContain('elif [ -f mvnw ]; then sh ./mvnw -B package -DskipTests;')
    expect(step('test')).toContain('elif [ -f gradlew ]; then sh ./gradlew --no-daemon test;')
    // a workspace that is recognisably nothing still gets what it always got
    expect(step('test')).toMatch(/else npm test; fi$/)
    expect(step('test', { command: 'make check' })).toBe('make check')
    expect(step('setup-java')).toBe('java -version')
  })
})
