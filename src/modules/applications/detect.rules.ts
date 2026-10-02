import type { AppKind } from './schemas.js'

/**
 * PLAN_6 A1 — the recommendation catalog, as DATA (§8, call 7).
 *
 * A new framework must be a row here, never a patch to `detect.ts`. Everything the
 * wizard prefills — build command, start command, port, app kind — comes from this
 * table; `detect.ts` only decides which rows match and how sure it is.
 *
 * Commands are written with a `{pm}` placeholder for node rules, substituted with
 * the package manager found in the lockfile. Nothing here is executed by this
 * module — A2 renders these into the shipped pipeline runner's step definitions.
 */

export interface StackRule {
  /** stable id — also what lands in `projects.framework`, so keep the shipped spellings */
  id: string
  label: string
  kind: AppKind
  language: 'node' | 'python' | 'go' | 'rust' | 'java' | 'php' | 'ruby' | 'static' | 'docker'
  /** any of these paths present (relative to rootDir) */
  files?: string[]
  /** any of these package.json dependencies (prod or dev) */
  deps?: string[]
  /** any of these strings appearing in a python/php/ruby manifest, case-insensitive */
  manifestContains?: { file: string; needles: string[] }
  installCommand?: string | null
  buildCommand?: string | null
  startCommand?: string | null
  port?: number
  /** higher wins when several rules match — framework beats runtime beats fallback */
  weight: number
  /** how sure a match makes us, before penalties */
  confidence: number
}

/**
 * Ordered by weight at match time, not here. Fallback rules (weight ≤ 20) exist so
 * a repo we barely recognise still gets a runnable guess with an honest confidence.
 */
export const STACK_RULES: StackRule[] = [
  // ---- node frameworks ---------------------------------------------------------------
  {
    id: 'nextjs',
    label: 'Next.js',
    kind: 'web',
    language: 'node',
    deps: ['next'],
    files: ['next.config.js', 'next.config.mjs', 'next.config.ts'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: '{pm} run start',
    port: 3000,
    weight: 90,
    confidence: 0.95,
  },
  {
    id: 'nuxt',
    label: 'Nuxt',
    kind: 'web',
    language: 'node',
    deps: ['nuxt'],
    files: ['nuxt.config.ts', 'nuxt.config.js'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: 'node .output/server/index.mjs',
    port: 3000,
    weight: 90,
    confidence: 0.95,
  },
  {
    id: 'sveltekit',
    label: 'SvelteKit',
    kind: 'web',
    language: 'node',
    deps: ['@sveltejs/kit'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: 'node build',
    port: 3000,
    weight: 90,
    confidence: 0.95,
  },
  {
    id: 'remix',
    label: 'Remix',
    kind: 'web',
    language: 'node',
    deps: ['@remix-run/node', '@remix-run/serve'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: '{pm} run start',
    port: 3000,
    weight: 90,
    confidence: 0.95,
  },
  {
    id: 'astro',
    label: 'Astro',
    kind: 'static',
    language: 'node',
    deps: ['astro'],
    files: ['astro.config.mjs', 'astro.config.ts'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: '{pm} run preview',
    port: 4321,
    weight: 85,
    confidence: 0.95,
  },
  {
    id: 'angular',
    label: 'Angular',
    kind: 'static',
    language: 'node',
    deps: ['@angular/core'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: null,
    port: 4200,
    weight: 85,
    confidence: 0.95,
  },
  {
    id: 'nestjs',
    label: 'NestJS',
    kind: 'api',
    language: 'node',
    deps: ['@nestjs/core'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: 'node dist/main.js',
    port: 3000,
    weight: 85,
    confidence: 0.95,
  },
  {
    id: 'cra',
    label: 'Create React App',
    kind: 'static',
    language: 'node',
    deps: ['react-scripts'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: null,
    port: 3000,
    weight: 80,
    confidence: 0.9,
  },
  {
    id: 'vite',
    label: 'Vite',
    kind: 'static',
    language: 'node',
    deps: ['vite'],
    files: ['vite.config.ts', 'vite.config.js'],
    installCommand: '{pm} install',
    buildCommand: '{pm} run build',
    startCommand: '{pm} run preview',
    port: 4173,
    weight: 70,
    confidence: 0.85,
  },
  {
    id: 'express',
    label: 'Express / Fastify',
    kind: 'api',
    language: 'node',
    deps: ['express', 'fastify', 'koa', '@hapi/hapi'],
    installCommand: '{pm} install',
    buildCommand: null,
    startCommand: '{pm} run start',
    port: 3000,
    weight: 60,
    confidence: 0.85,
  },
  {
    id: 'node',
    label: 'Node.js',
    kind: 'api',
    language: 'node',
    files: ['package.json'],
    installCommand: '{pm} install',
    buildCommand: null,
    startCommand: '{pm} run start',
    port: 3000,
    weight: 20,
    confidence: 0.6,
  },

  // ---- python ------------------------------------------------------------------------
  {
    id: 'fastapi',
    label: 'FastAPI',
    kind: 'api',
    language: 'python',
    manifestContains: { file: 'requirements.txt', needles: ['fastapi'] },
    installCommand: 'pip install -r requirements.txt',
    buildCommand: null,
    startCommand: 'uvicorn main:app --host 0.0.0.0 --port 8000',
    port: 8000,
    weight: 90,
    confidence: 0.9,
  },
  {
    id: 'django',
    label: 'Django',
    kind: 'web',
    language: 'python',
    files: ['manage.py'],
    installCommand: 'pip install -r requirements.txt',
    buildCommand: 'python manage.py collectstatic --noinput',
    startCommand: 'gunicorn --bind 0.0.0.0:8000 config.wsgi',
    port: 8000,
    weight: 90,
    confidence: 0.85,
  },
  {
    id: 'flask',
    label: 'Flask',
    kind: 'api',
    language: 'python',
    manifestContains: { file: 'requirements.txt', needles: ['flask'] },
    installCommand: 'pip install -r requirements.txt',
    buildCommand: null,
    startCommand: 'gunicorn --bind 0.0.0.0:5000 app:app',
    port: 5000,
    weight: 85,
    confidence: 0.85,
  },
  {
    id: 'python',
    label: 'Python',
    kind: 'api',
    language: 'python',
    files: ['requirements.txt', 'pyproject.toml', 'Pipfile'],
    installCommand: 'pip install -r requirements.txt',
    buildCommand: null,
    startCommand: 'python main.py',
    port: 8000,
    weight: 20,
    confidence: 0.55,
  },

  // ---- compiled / other runtimes -------------------------------------------------------
  {
    id: 'go',
    label: 'Go',
    kind: 'api',
    language: 'go',
    files: ['go.mod'],
    installCommand: 'go mod download',
    buildCommand: 'go build -o app ./...',
    startCommand: './app',
    port: 8080,
    weight: 80,
    confidence: 0.9,
  },
  {
    id: 'rust',
    label: 'Rust',
    kind: 'api',
    language: 'rust',
    files: ['Cargo.toml'],
    installCommand: null,
    buildCommand: 'cargo build --release',
    startCommand: './target/release/app',
    port: 8080,
    weight: 80,
    confidence: 0.85,
  },
  {
    id: 'maven',
    label: 'Java (Maven)',
    kind: 'api',
    language: 'java',
    files: ['pom.xml'],
    installCommand: null,
    buildCommand: 'mvn -B package -DskipTests',
    startCommand: 'java -jar target/app.jar',
    port: 8080,
    weight: 80,
    confidence: 0.8,
  },
  {
    id: 'gradle',
    label: 'Java (Gradle)',
    kind: 'api',
    language: 'java',
    files: ['build.gradle', 'build.gradle.kts'],
    installCommand: null,
    buildCommand: './gradlew build -x test',
    startCommand: 'java -jar build/libs/app.jar',
    port: 8080,
    weight: 80,
    confidence: 0.8,
  },
  {
    id: 'php',
    label: 'PHP (Composer)',
    kind: 'web',
    language: 'php',
    files: ['composer.json'],
    installCommand: 'composer install --no-dev --optimize-autoloader',
    buildCommand: null,
    startCommand: 'php -S 0.0.0.0:8080 -t public',
    port: 8080,
    weight: 70,
    confidence: 0.8,
  },
  {
    id: 'rails',
    label: 'Ruby on Rails',
    kind: 'web',
    language: 'ruby',
    files: ['config.ru'],
    installCommand: 'bundle install',
    buildCommand: null,
    startCommand: 'bundle exec puma -p 3000',
    port: 3000,
    weight: 75,
    confidence: 0.8,
  },

  // ---- no build system at all -----------------------------------------------------------
  {
    id: 'static',
    label: 'Static site',
    kind: 'static',
    language: 'static',
    files: ['index.html'],
    installCommand: null,
    buildCommand: null,
    startCommand: null,
    port: 80,
    weight: 10,
    confidence: 0.6,
  },
]

/** Probed on every detect — the cheap signals that decide which rules can match. */
export const CORE_PROBE_FILES = [
  'package.json',
  'Dockerfile',
  'docker-compose.yml',
  'requirements.txt',
  'pyproject.toml',
  'Pipfile',
  'manage.py',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'config.ru',
  'index.html',
] as const

/** Probed only when the core pass leaves the stack ambiguous — keeps API calls down. */
export const EXTRA_PROBE_FILES = [
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'nuxt.config.ts',
  'nuxt.config.js',
  'vite.config.ts',
  'vite.config.js',
  'astro.config.mjs',
  'astro.config.ts',
] as const

/** Lockfile → package manager. First hit wins, so keep the specific ones first. */
export const LOCKFILES: { file: string; packageManager: 'pnpm' | 'yarn' | 'bun' | 'npm' }[] = [
  { file: 'pnpm-lock.yaml', packageManager: 'pnpm' },
  { file: 'yarn.lock', packageManager: 'yarn' },
  { file: 'bun.lockb', packageManager: 'bun' },
  { file: 'package-lock.json', packageManager: 'npm' },
]

/** Files that mean "this repo holds many apps" — one Application per package, not per repo. */
export const MONOREPO_MARKERS = ['pnpm-workspace.yaml', 'lerna.json', 'turbo.json', 'nx.json'] as const

/**
 * Where a Dockerfile lives when it is not `./Dockerfile`, best first. Probed only
 * when the plain name is absent. Development and test variants are deliberately
 * not here: building production from `Dockerfile.dev` is a wrong answer that works.
 */
export const DOCKERFILE_CANDIDATES = [
  'Dockerfile',
  'dockerfile',
  'Containerfile',
  'Dockerfile.prod',
  'Dockerfile.production',
  'docker/Dockerfile',
] as const

export const NODE_VERSION_FILES = ['.nvmrc', '.node-version'] as const

/** Below this the wizard asks instead of prefilling (§8, call 7). */
export const REVIEW_THRESHOLD = 0.6
