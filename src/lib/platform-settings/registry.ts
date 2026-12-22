import type { Config } from '../../config.js'

/**
 * docs/PLATFORM_SETTINGS.md §3 rule 1 — the ONLY settings that may be stored in
 * `platform_settings`. Everything else in `config.ts` stays env-only.
 *
 * Before a key is added here, check nothing captures it at module load
 * (`const x = config.KEY` at top level, or a value read once into a constructor
 * that is never rebuilt): a captured value never sees a change, so it must be
 * marked `apply: 'restart'`.
 */

export type SettingApply = 'live' | 'restart'

export interface SettingDef {
  key: keyof Config & string
  group: string
  label: string
  description: string
  apply: SettingApply
  /** how the UI edits it; the server validates with the config.ts field regardless */
  input: 'number' | 'boolean' | 'text' | 'select'
  options?: readonly string[]
  /** shown beside a number: the unit the stored value is in */
  unit?: 'ms' | 'seconds' | 'minutes' | 'MB' | 'CPUs' | 'lines' | 'runs' | 'builds'
}

export const SETTING_GROUPS = ['Builds', 'BuildKit', 'Build jobs', 'Debug sessions'] as const

export const PLATFORM_SETTINGS: readonly SettingDef[] = [
  // ---- Builds ----------------------------------------------------------------------------
  {
    key: 'PIPELINE_WORKER_CONCURRENCY',
    group: 'Builds',
    label: 'Runs per worker',
    description:
      'Pipeline runs one worker process drives at once. With build hosts added, one worker drives all of them, so keep this at least the sum of their run slots.',
    apply: 'live',
    input: 'number',
    unit: 'runs',
  },
  {
    key: 'PIPELINE_JOB_TIMEOUT_MS',
    group: 'Builds',
    label: 'Job timeout',
    description: 'Longest a pipeline job may run. Time spent queued for the Docker host is not counted.',
    apply: 'live',
    input: 'number',
    unit: 'ms',
  },
  {
    key: 'PIPELINE_DOCKER_SLOT_WAIT_MS',
    group: 'Builds',
    label: 'Wait for a build slot',
    description: 'How long an image build may queue for a free slot before it fails.',
    apply: 'live',
    input: 'number',
    unit: 'ms',
  },
  {
    key: 'PIPELINE_DOCKER_BUILD_SLOTS',
    group: 'Builds',
    label: 'Classic build slots (DOCKER_HOST)',
    description:
      'Classic-builder image builds at once on the Docker host from the environment. Above 1 risks corrupting its image store. Build hosts in the registry set their own.',
    apply: 'live',
    input: 'number',
    unit: 'builds',
  },
  {
    key: 'PIPELINE_IMAGE_BUILDER',
    group: 'Builds',
    label: 'Image builder',
    description: 'Which builder a docker-build step uses unless the step names one. BuildKit falls back to classic when buildkitd does not answer.',
    apply: 'live',
    input: 'select',
    options: ['classic', 'buildkit'],
  },
  {
    key: 'PIPELINE_DOCKER_LAYER_CACHE',
    group: 'Builds',
    label: 'Registry layer cache',
    description: 'Builds to a registry tag read and write a layer cache beside the image.',
    apply: 'live',
    input: 'boolean',
  },
  {
    key: 'PIPELINE_DEP_CACHE_PR_SEED',
    group: 'Builds',
    label: 'Pull requests start from the dependency cache',
    description: 'A pull-request build copies the default branch’s download cache (read-only) instead of starting empty.',
    apply: 'live',
    input: 'boolean',
  },
  {
    key: 'PIPELINE_SLIM_IMAGES',
    group: 'Builds',
    label: 'Slim generated Node images',
    description: 'Before packaging, a generated Node image sends only the app’s own folder (outside workspace monorepos) and drops dev dependencies. Each part is skipped, with the reason in the build log, when it cannot be shown safe.',
    apply: 'live',
    input: 'boolean',
  },
  {
    key: 'PIPELINE_NEXT_BUILD_CACHE',
    group: 'Builds',
    label: 'Keep the Next.js build cache',
    description: 'A Next.js app’s .next/cache is kept between builds in the project’s dependency cache, so next build starts warm. Pull requests get a throwaway copy. Needs the dependency cache on.',
    apply: 'live',
    input: 'boolean',
  },
  {
    key: 'PIPELINE_DEFAULT_IMAGE',
    group: 'Builds',
    label: 'Default job image',
    description: 'Image a job runs in when its runsOn is not a known alias or an image name.',
    apply: 'live',
    input: 'text',
  },
  // ---- BuildKit --------------------------------------------------------------------------
  {
    key: 'PIPELINE_BUILDKIT_CONCURRENCY',
    group: 'BuildKit',
    label: 'Builds per buildkitd',
    description: 'Image builds at once on one buildkitd. A build host can override it.',
    apply: 'live',
    input: 'number',
    unit: 'builds',
  },
  {
    key: 'PIPELINE_BUILDKIT_SPILL_AFTER_MS',
    group: 'BuildKit',
    label: 'Wait for the usual builder',
    description: 'How long a build waits for the builder that has its cache before taking a free one elsewhere in the pool.',
    apply: 'live',
    input: 'number',
    unit: 'ms',
  },
  {
    key: 'PIPELINE_BUILDKIT_DOWN_MS',
    group: 'BuildKit',
    label: 'Skip an unreachable builder for',
    description: 'A builder that did not answer is tried last for this long.',
    apply: 'live',
    input: 'number',
    unit: 'ms',
  },
  {
    key: 'PIPELINE_BUILDKIT_PUSH_DIRECT',
    group: 'BuildKit',
    label: 'Push straight from BuildKit',
    description: 'Registry images are pushed from the build output instead of being loaded into the Docker daemon first.',
    apply: 'live',
    input: 'boolean',
  },
  // ---- Build jobs ------------------------------------------------------------------------
  {
    key: 'PIPELINE_MAX_JOB_CPUS',
    group: 'Build jobs',
    label: 'Most CPUs a job may ask for',
    description: 'Ceiling on a job’s resources.cpus.',
    apply: 'live',
    input: 'number',
    unit: 'CPUs',
  },
  {
    key: 'PIPELINE_MAX_JOB_MEMORY_MB',
    group: 'Build jobs',
    label: 'Most memory a job may ask for',
    description: 'Ceiling on a job’s resources.memoryMb.',
    apply: 'live',
    input: 'number',
    unit: 'MB',
  },
  {
    key: 'PIPELINE_MAX_JOB_DISK_MB',
    group: 'Build jobs',
    label: 'Most disk a job may ask for',
    description: 'Ceiling on a job’s resources.diskMb (where the storage driver can enforce it).',
    apply: 'live',
    input: 'number',
    unit: 'MB',
  },
  {
    key: 'PIPELINE_LOG_MAX_LINES',
    group: 'Build jobs',
    label: 'Log lines kept per run',
    description: 'Lines of build log stored per run.',
    apply: 'live',
    input: 'number',
    unit: 'lines',
  },
  {
    key: 'PIPELINE_SCAN_TIMEOUT_SECONDS',
    group: 'Build jobs',
    label: 'Security scan timeout',
    description: 'Longest one scan step may run.',
    apply: 'live',
    input: 'number',
    unit: 'seconds',
  },
  // ---- Debug sessions --------------------------------------------------------------------
  {
    key: 'PIPELINE_DEBUG_ENABLED',
    group: 'Debug sessions',
    label: '“Debug this job” allowed',
    description: 'Whether a failed job can be opened in a browser terminal.',
    apply: 'live',
    input: 'boolean',
  },
  {
    key: 'PIPELINE_DEBUG_MAX_MINUTES',
    group: 'Debug sessions',
    label: 'Longest debug session',
    description: 'A debug session ends after this long, idle or not.',
    apply: 'live',
    input: 'number',
    unit: 'minutes',
  },
  {
    key: 'PIPELINE_DEBUG_IDLE_MINUTES',
    group: 'Debug sessions',
    label: 'Idle debug session ends after',
    description: 'A debug session nobody typed into for this long ends.',
    apply: 'live',
    input: 'number',
    unit: 'minutes',
  },
]

const BY_KEY = new Map(PLATFORM_SETTINGS.map((d) => [d.key, d]))

export function settingDef(key: string): SettingDef | undefined {
  return BY_KEY.get(key as SettingDef['key'])
}
