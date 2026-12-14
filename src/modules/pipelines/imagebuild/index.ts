import { config } from '../../../config.js'
import { buildkitBuilder } from './buildkit.js'
import { classicBuilder } from './classic.js'
import type { ImageBuilder, ImageBuilderName } from './types.js'

export type { ImageBuilder, ImageBuilderName, ImageBuildIO, ImageBuildRequest, ImageBuildResult, RegistryAuth } from './types.js'

export interface BuilderChoice {
  builder: ImageBuilder
  /** where the choice came from, for the build log */
  source: 'with.builder' | 'PIPELINE_IMAGE_BUILDER'
}

const BUILDERS: Record<ImageBuilderName, ImageBuilder> = { classic: classicBuilder, buildkit: buildkitBuilder }

/**
 * Which driver builds this image (docs/BUILDKIT.md). A step's `with.builder`
 * wins, so one pipeline can try BuildKit (or stay on classic) without moving
 * the deployment; anything else follows PIPELINE_IMAGE_BUILDER. An unknown
 * `with.builder` value is ignored rather than failing the build — it is a
 * preference about speed, never about what gets built.
 */
export function selectImageBuilder(w: Record<string, unknown>): BuilderChoice {
  const asked = typeof w.builder === 'string' ? w.builder.trim().toLowerCase() : ''
  if (asked === 'classic' || asked === 'buildkit') return { builder: BUILDERS[asked], source: 'with.builder' }
  return { builder: BUILDERS[config.PIPELINE_IMAGE_BUILDER], source: 'PIPELINE_IMAGE_BUILDER' }
}
