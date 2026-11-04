import { describe, expect, it } from 'vitest'
import { rewriteImageStep } from '../src/modules/applications/pipeline.js'
import {
  generatePipeline,
  IMAGE_STEP_NAME,
  imageStepRunFor,
  type TemplateInput,
} from '../src/modules/applications/templates.js'

/**
 * A start command or port saved after the first deploy has to reach the stored
 * "Prepare container image" step, or the next build bakes the old `CMD` in.
 * Pure half: what the generator writes, and which stored steps may be rewritten.
 */

const vite = (startCommand: string, port = 5173): TemplateInput => ({
  imageRef: 'app:{version}',
  runtime: 'container',
  config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand, port, rootDir: 'frontend' },
  detected: { language: 'node', framework: 'vite' },
  environment: 'production',
  branches: ['main'],
  rootDir: 'frontend',
})

const OLD = 'npm run preview'
const NEW = 'npm run preview -- --host 0.0.0.0 --port 5173 --strictPort'

describe('imageStepRunFor', () => {
  it('is exactly the run the generated pipeline stores', () => {
    const steps = generatePipeline('simple', vite(OLD)).definition.jobs.flatMap((j) => j.steps)
    const step = steps.find((s) => s.name === IMAGE_STEP_NAME)
    expect(step?.run).toBe(imageStepRunFor(vite(OLD)))
    expect(step?.run).toContain(`CMD ${OLD}`)
  })

  it('is null where no image step is written', () => {
    expect(imageStepRunFor({ ...vite(OLD), runtime: 'static' })).toBeNull()
    expect(imageStepRunFor({ ...vite(OLD), runtime: 'script' })).toBeNull()
  })
})

describe('rewriteImageStep', () => {
  const was = imageStepRunFor(vite(OLD))!
  const want = imageStepRunFor(vite(NEW))!

  it('replaces a step that is still exactly ours', () => {
    expect(rewriteImageStep(was, was, want)).toBe(want)
  })

  it('follows a new start command through a step an older generator wrote', () => {
    // a line the current generator no longer writes, and the CMD still as we wrote it
    const older = was.replace('WORKDIR /app\n', 'WORKDIR /app\nRUN echo older-generator\n')
    const next = rewriteImageStep(older, was, want)
    expect(next).toContain(`CMD ${NEW}`)
    expect(next).toContain('RUN echo older-generator')
  })

  it('moves EXPOSE with the port', () => {
    const next = rewriteImageStep(was, was, imageStepRunFor(vite(OLD, 4173))!)
    expect(next).toContain('EXPOSE 4173')
    expect(next).not.toContain('EXPOSE 5173')
  })

  it('leaves a hand-edited CMD alone', () => {
    const edited = was.replace(`CMD ${OLD}`, 'CMD ["npx", "serve", "dist"]')
    expect(rewriteImageStep(edited, was, want)).toBeNull()
  })

  it('is a no-op when the step already says what we want', () => {
    expect(rewriteImageStep(want, was, want)).toBe(want)
  })
})
