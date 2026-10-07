import { describe, expect, it } from 'vitest'
import { DEP_CACHE_DIR, dependencyCache } from '../src/modules/pipelines/dockerhost.js'

describe('dependency cache', () => {
  it('gives a project its own volume and points Maven and Gradle at it', () => {
    const cache = dependencyCache('p-1', 'push')
    expect(cache.binds).toEqual([`ibrahim-deps-p-1:${DEP_CACHE_DIR}`])
    expect(cache.env).toContain(`MAVEN_OPTS=-Dmaven.repo.local=${DEP_CACHE_DIR}/m2/repository`)
    expect(cache.env).toContain(`GRADLE_USER_HOME=${DEP_CACHE_DIR}/gradle`)
    expect(dependencyCache('p-2', 'push').binds).not.toEqual(cache.binds)
  })

  it('gives a pull request none, so unreviewed code cannot leave a jar for a release build', () => {
    expect(dependencyCache('p-1', 'pr')).toEqual({ binds: [], env: [] })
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
