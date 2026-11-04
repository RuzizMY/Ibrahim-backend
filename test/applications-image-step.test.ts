import { describe, expect, it } from 'vitest'
import {
  generatePipeline,
  IMAGE_STEP_NAME,
  imageStepRunFor,
  reachableViteStart,
  rewriteImageStep,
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
    expect(step?.run).toContain(`CMD ${OLD} -- --host 0.0.0.0 --port 5173 --strictPort`)
  })

  it('is null where no image step is written', () => {
    expect(imageStepRunFor({ ...vite(OLD), runtime: 'static' })).toBeNull()
    expect(imageStepRunFor({ ...vite(OLD), runtime: 'script' })).toBeNull()
  })
})

describe('reachableViteStart', () => {
  it('opens the preview on every interface, on the probed port', () => {
    expect(reachableViteStart('npm run preview', 5173)).toBe('npm run preview -- --host 0.0.0.0 --port 5173 --strictPort')
    expect(reachableViteStart('npx vite preview', 4173)).toBe('npx vite preview --host 0.0.0.0 --port 4173 --strictPort')
  })

  it('gives pnpm, yarn and bun the flags without a separator', () => {
    // pnpm forwards a literal `--`, which vite reads as the end of its options
    expect(reachableViteStart('pnpm run preview', 4173)).toBe('pnpm run preview --host 0.0.0.0 --port 4173 --strictPort')
    expect(reachableViteStart('yarn preview', 4173)).toBe('yarn preview --host 0.0.0.0 --port 4173 --strictPort')
    expect(reachableViteStart('bun run preview', 4173)).toBe('bun run preview --host 0.0.0.0 --port 4173 --strictPort')
  })

  it('keeps flags somebody already passed', () => {
    expect(reachableViteStart('npm run preview -- --port 8080', 8080)).toBe(
      'npm run preview -- --port 8080 --host 0.0.0.0 --strictPort',
    )
    expect(reachableViteStart(NEW, 5173)).toBe(NEW)
    expect(reachableViteStart('npm run preview -- --host=::', 5173)).toBe('npm run preview -- --host=::')
  })

  it('leaves anything that is not the preview alone', () => {
    expect(reachableViteStart('npx serve -s dist', 3000)).toBe('npx serve -s dist')
    expect(reachableViteStart('npm run preview && echo done', 3000)).toBe('npm run preview && echo done')
    expect(reachableViteStart('npm start', 3000)).toBe('npm start')
  })

  it('applies only to a vite app, and only to the image', () => {
    const next = { ...vite(OLD), detected: { language: 'node', framework: 'nextjs' } }
    expect(imageStepRunFor(next)).toContain(`CMD ${OLD}\n`)
    expect(imageStepRunFor(vite(OLD), { viteReachable: false })).toContain(`CMD ${OLD}\n`)
  })
})

describe('rewriteImageStep', () => {
  const was = imageStepRunFor(vite(OLD))!
  // OLD and NEW now generate the same image, so the rewrite needs a real change
  const OTHER = 'node server.js'
  const want = imageStepRunFor(vite(OTHER))!

  it('upgrades a step written before the vite flags existed', () => {
    const plain = imageStepRunFor(vite(OLD), { viteReachable: false })!
    expect(rewriteImageStep(plain, plain, was)).toBe(was)
  })

  it('replaces a step that is still exactly ours', () => {
    expect(rewriteImageStep(was, was, want)).toBe(want)
  })

  it('follows a new start command through a step an older generator wrote', () => {
    // a line the current generator no longer writes, and the CMD still as we wrote it
    const older = was.replace('WORKDIR /app\n', 'WORKDIR /app\nRUN echo older-generator\n')
    const next = rewriteImageStep(older, was, want)
    expect(next).toContain(`CMD ${OTHER}`)
    expect(next).toContain('RUN echo older-generator')
  })

  it('moves EXPOSE with the port', () => {
    const next = rewriteImageStep(was, was, imageStepRunFor(vite(OLD, 4173))!)
    expect(next).toContain('EXPOSE 4173')
    expect(next).not.toContain('EXPOSE 5173')
  })

  it('leaves a hand-edited CMD alone', () => {
    const edited = was.replace(/^CMD .*$/m, 'CMD ["npx", "serve", "dist"]')
    expect(rewriteImageStep(edited, was, want)).toBeNull()
  })

  it('is a no-op when the step already says what we want', () => {
    expect(rewriteImageStep(want, was, want)).toBe(want)
  })
})
