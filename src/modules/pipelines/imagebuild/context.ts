import type { Readable } from 'node:stream'
import type Docker from 'dockerode'
import { readFileFromContainer, stripTarPrefix } from '../dockerhost.js'
import { contextFilter } from '../dockerignore.js'

/**
 * The build context every driver sends: the context folder read out of the job
 * container as a tar, re-rooted, with `.dockerignore` applied on the way
 * through (pipelines/dockerignore.ts). The docker CLI filters before it sends
 * and the daemon never does; we are the CLI here. One implementation, so the
 * filter cannot differ between drivers.
 */

export interface ContextStats {
  /** whether a `.dockerignore` was found and applied */
  filtered: boolean
  skippedEntries: number
  skippedBytes: number
  /** hard links dropped because the file they point at was ignored */
  brokenLinks: string[]
}

export interface BuildContextSource {
  /** open a fresh context stream; re-entrant, since a consumer drains what it is sent */
  open(): Promise<{ stream: Readable; source: Readable; stats: ContextStats }>
}

export async function buildContextSource(
  container: Docker.Container,
  segments: string[],
  dockerfile: string,
): Promise<BuildContextSource> {
  const root = ['/workspace', ...segments].join('/')
  const keep = contextFilter(await readFileFromContainer(container, `${root}/.dockerignore`, 256 * 1024), dockerfile)
  return {
    async open() {
      // getArchive roots entries at the folder's own name ("workspace/", "backend/")
      const source = (await container.getArchive({ path: root })) as unknown as Readable
      const stats: ContextStats = { filtered: keep !== null, skippedEntries: 0, skippedBytes: 0, brokenLinks: [] }
      const stream = stripTarPrefix(
        source,
        keep
          ? {
              keep,
              onSkip: (_path, size) => {
                stats.skippedEntries++
                stats.skippedBytes += size
              },
              onBrokenLink: (path) => {
                stats.brokenLinks.push(path)
              },
            }
          : {},
      )
      return { stream, source, stats }
    },
  }
}

/** the log lines describing what `.dockerignore` left out — empty when none was applied */
export function describeContextStats(stats: ContextStats): string[] {
  if (!stats.filtered) return []
  const lines = [
    `.dockerignore left out ${stats.skippedEntries} entr${stats.skippedEntries === 1 ? 'y' : 'ies'} (${(stats.skippedBytes / 1_048_576).toFixed(1)} MB)`,
  ]
  if (stats.brokenLinks.length > 0) {
    lines.push(
      `.dockerignore: ${stats.brokenLinks.length} hard link(s) dropped because the file they point at is ignored (${stats.brokenLinks.slice(0, 3).join(', ')}${stats.brokenLinks.length > 3 ? ', …' : ''})`,
    )
  }
  return lines
}
