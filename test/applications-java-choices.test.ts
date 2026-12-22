import { describe, expect, it } from 'vitest'
import { detectRepo } from '../src/modules/applications/detect.js'
import { appConfigSchema } from '../src/modules/applications/schemas.js'
import { generateDockerfile, runnerImageFor } from '../src/modules/applications/templates.js'
import type { GitProviderDriver } from '../src/modules/pipelines/providers.js'

/** The Java choices the wizard offers: build tool, JDK version, JDK vendor. */

const driverFor = (files: Record<string, string>): GitProviderDriver =>
  ({ fetchFile: async (_repo: string, _ref: string, path: string) => files[path] ?? null }) as unknown as GitProviderDriver

const detect = (files: Record<string, string>) => detectRepo(driverFor(files), 'acme/app', 'main')

const SPRING_POM =
  '<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><properties><java.version>17</java.version></properties></project>'

describe('java build tool', () => {
  it('offers the detected framework for both tools and says which one the repository has', async () => {
    const d = await detect({ 'pom.xml': SPRING_POM, mvnw: '#!/bin/sh\n' })
    expect(d.javaBuildTool).toBe('maven')
    const [maven, gradle] = d.javaBuildOptions
    expect(maven).toMatchObject({
      tool: 'maven',
      framework: 'spring-boot-maven',
      buildCommand: 'sh ./mvnw -B package -DskipTests',
      startCommand: 'java -jar target/*.jar',
      present: true,
    })
    // the same framework, not a plain Gradle build: `bootJar` and its one jar
    expect(gradle).toMatchObject({
      tool: 'gradle',
      framework: 'spring-boot-gradle',
      buildCommand: 'gradle --no-daemon bootJar',
      startCommand: 'java -jar build/libs/*.jar',
      testCommand: 'gradle --no-daemon test',
      present: false,
    })
  })

  it('keeps Gradle when a repository carries both manifests and Gradle is what matched', async () => {
    const d = await detect({ 'build.gradle': 'plugins { id "io.quarkus" }\n', gradlew: '#!/bin/sh\n', 'pom.xml': '<project/>' })
    expect(d.framework).toBe('quarkus-gradle')
    expect(d.javaBuildTool).toBe('gradle')
    expect(d.javaBuildOptions.map((o) => [o.framework, o.present])).toEqual([
      ['quarkus-maven', true],
      ['quarkus-gradle', true],
    ])
  })

  it('pairs the plain rules, and offers nothing off java', async () => {
    const plain = await detect({ 'pom.xml': '<project/>' })
    expect(plain.javaBuildOptions.map((o) => o.framework)).toEqual(['maven', 'gradle'])
    const node = await detect({ 'package.json': '{"scripts":{"start":"node ."}}' })
    expect(node.javaBuildTool).toBeNull()
    expect(node.javaBuildOptions).toEqual([])
  })
})

describe('jdk', () => {
  it('bases the image on the chosen vendor and version', () => {
    const from = (distribution: string | null, version: string | null) =>
      generateDockerfile('java', { javaDistribution: distribution as never }, version).split('\n')[0]
    expect(from(null, null)).toBe('FROM eclipse-temurin:21-jre')
    expect(from('temurin', '17')).toBe('FROM eclipse-temurin:17-jre')
    expect(from('corretto', '17')).toBe('FROM amazoncorretto:17')
    expect(from('zulu', '25')).toBe('FROM azul/zulu-openjdk:25-jre')
    expect(from('liberica', '1.8')).toBe('FROM bellsoft/liberica-openjre-debian:8')
  })

  it('refuses a vendor it has no image for', () => {
    expect(appConfigSchema.safeParse({ javaDistribution: 'corretto' }).success).toBe(true)
    expect(appConfigSchema.safeParse({ javaDistribution: 'oracle' }).success).toBe(false)
  })

  it('builds Java 25 on a Gradle that supports it', () => {
    expect(runnerImageFor('java', null, ['gradle build'], '25')).toBe('gradle:9-jdk25')
    expect(runnerImageFor('java', null, ['gradle build'], '11')).toBe('gradle:8-jdk11')
    expect(runnerImageFor('java', null, ['gradle build'], '21')).toBe('gradle-21')
  })
})
