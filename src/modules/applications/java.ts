/**
 * The choices a Java application has that its repository cannot always make for
 * it: which vendor's JDK the image carries, and which build tool builds it.
 */

/**
 * JDK builds the runtime image can be based on. Every one is the same OpenJDK
 * source built and supported by somebody else, so the jar a Temurin JDK compiled
 * runs on any of them: the distribution names the image that RUNS the
 * application, and the build job keeps the one toolchain it is known to work on.
 */
export const JAVA_DISTRIBUTIONS = ['temurin', 'corretto', 'zulu', 'liberica'] as const
export type JavaDistribution = (typeof JAVA_DISTRIBUTIONS)[number]

/** `major` is already a plain number — see `javaMajor`. */
export function javaRuntimeImage(distribution: string | null | undefined, major: string): string {
  switch (distribution) {
    case 'corretto':
      // Amazon publishes no JRE-only tag; this is the JDK
      return `amazoncorretto:${major}`
    case 'zulu':
      return `azul/zulu-openjdk:${major}-jre`
    case 'liberica':
      return `bellsoft/liberica-openjre-debian:${major}`
    default:
      return `eclipse-temurin:${major}-jre`
  }
}

export const JAVA_BUILD_TOOLS = ['maven', 'gradle'] as const
export type JavaBuildTool = (typeof JAVA_BUILD_TOOLS)[number]

/**
 * What switching build tool means for one repository: the same framework's
 * commands, written for the other tool. `present` is whether the repository has
 * that tool's manifest — the other one is offered, never preselected.
 */
export interface JavaBuildOption {
  tool: JavaBuildTool
  framework: string
  label: string
  buildCommand: string | null
  startCommand: string | null
  testCommand: string | null
  present: boolean
}

/** `quarkus-gradle` → `quarkus`; the plain `maven` / `gradle` rules have no family. */
export const javaFamilyOf = (ruleId: string): string => ruleId.replace(/-?(?:maven|gradle)$/, '')

export const javaToolOf = (ruleId: string): JavaBuildTool | null =>
  ruleId.endsWith('gradle') ? 'gradle' : ruleId.endsWith('maven') ? 'maven' : null
