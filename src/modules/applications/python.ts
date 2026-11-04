/**
 * What a Python repository says about itself: which interpreter it wants, which
 * tool installs it, and which module the server should load.
 *
 * Shared by detection (which reads the repo), the pipeline templates (which turn
 * a version into an image tag) and the host recipes (which pick an interpreter),
 * so the three cannot hold different opinions of the same text.
 */

export const DEFAULT_PYTHON_MINOR = 12

/** Read only for a python stack — the interpreter version, when the manifest is silent. */
export const PYTHON_VERSION_FILES = ['.python-version', 'runtime.txt'] as const

/** Presence decides the installer; the lock is what makes an install repeatable. */
export const PYTHON_LOCK_FILES = ['uv.lock', 'poetry.lock', 'Pipfile.lock'] as const

/**
 * Where an application object usually lives, best first. Read only for a python
 * stack. `src/` layouts are deliberately absent: the module is not importable
 * from the project root there, so naming it would be a start command that fails.
 */
export const PYTHON_ENTRY_FILES = [
  'main.py',
  'app.py',
  'wsgi.py',
  'asgi.py',
  'application.py',
  'app/main.py',
  'app/__init__.py',
] as const

const validMinor = (n: number): boolean => Number.isInteger(n) && n >= 8 && n < 100

/**
 * `3.N` out of whatever was written down, or null when it names no Python 3.
 *
 * The text is a version (`3.11.4`, `python-3.11.4`) or a CONSTRAINT
 * (`>=3.10`, `^3.11`, `>=3.9,<3.12`, `~=3.11`), and a constraint must never be
 * pasted into an image tag. An open lower bound is satisfied by the current
 * default, so it takes that rather than pinning a build to the oldest release
 * the author still tolerated — `nodeMajor` makes the same call for `>=18`.
 */
export function pythonVersionOf(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim()
  const minorAfter = (pattern: RegExp): number | null => {
    const m = pattern.exec(text)
    return m ? Number(m[1]) : null
  }
  const first = minorAfter(/(?<![\d.])3\.(\d{1,2})(?!\d)/)
  if (first === null) return null

  // `>=3.10`, `>3.10`, poetry's `^3.10`, and `~=3.10` (which is `>=3.10, ==3.*`)
  const floor = minorAfter(/(?:>=?|\^)\s*3\.(\d{1,2})(?!\d)/) ?? minorAfter(/~=\s*3\.(\d{1,2})(?![\d.])/)
  const below = minorAfter(/<\s*3\.(\d{1,2})(?!\d)/)
  const upTo = minorAfter(/<=\s*3\.(\d{1,2})(?!\d)/)
  const ceiling = upTo ?? (below !== null ? below - 1 : null)

  let minor = first
  if (floor !== null) minor = Math.max(floor, Math.min(DEFAULT_PYTHON_MINOR, ceiling ?? DEFAULT_PYTHON_MINOR))
  else if (ceiling !== null) minor = Math.min(DEFAULT_PYTHON_MINOR, ceiling)
  return validMinor(minor) ? `3.${minor}` : null
}

/** For an image tag or an interpreter name: always a version, the default when unsaid. */
export function pythonMinor(version?: string | null): string {
  return pythonVersionOf(version) ?? `3.${DEFAULT_PYTHON_MINOR}`
}

/**
 * The interpreter a repository declares, most specific source first: a pinned
 * version file outranks a range in the manifest.
 */
export function pythonVersionFrom(files: Map<string, string | null>): string | null {
  // pyenv allows several lines and names like `pypy3.9`; only a CPython version counts
  const pinned = (files.get('.python-version') ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /^\d/.test(l))
  const pyproject = files.get('pyproject.toml') ?? ''
  const candidates = [
    pinned,
    /^\s*python-(\S+)/m.exec(files.get('runtime.txt') ?? '')?.[1],
    /^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(pyproject)?.[1],
    // poetry spells it as a dependency
    /^\s*python\s*=\s*["']([^"']+)["']/m.exec(pyproject)?.[1],
    /^\s*python_(?:full_)?version\s*=\s*["']([^"']+)["']/m.exec(files.get('Pipfile') ?? '')?.[1],
  ]
  for (const candidate of candidates) {
    const version = pythonVersionOf(candidate)
    if (version) return version
  }
  return null
}

export type PythonPackageManager = 'pip' | 'poetry' | 'uv' | 'pipenv'

/** A lock names its tool outright; without one the manifest does. */
export function pythonPackageManager(files: Map<string, string | null>): PythonPackageManager | null {
  const has = (file: string): boolean => files.get(file) != null
  if (has('uv.lock')) return 'uv'
  if (has('poetry.lock') || /^\s*\[tool\.poetry\]/m.test(files.get('pyproject.toml') ?? '')) return 'poetry'
  if (has('requirements.txt')) return 'pip'
  if (has('Pipfile')) return 'pipenv'
  if (has('pyproject.toml')) return 'pip'
  return null
}

/**
 * One install command per tool, written to work in all three places it runs:
 * the build job, the image, and a venv on a host. Each therefore installs into
 * the interpreter that is ACTIVE rather than into an environment of the tool's
 * own, because the start command will not go looking for one.
 *
 *  - poetry: `--no-root`, because an application repository is rarely an
 *    installable package and Poetry 2 fails the install when it is not.
 *  - uv: the lock is exported and installed with pip. `uv sync` would honour it
 *    too, but into a `.venv` the start command does not use.
 */
export function pythonInstallCommand(
  manager: PythonPackageManager | null,
  files: Map<string, string | null>,
): string | null {
  const has = (file: string): boolean => files.get(file) != null
  switch (manager) {
    case 'uv':
      return (
        'pip install uv && uv export --frozen --no-dev --no-emit-project --no-hashes -o /tmp/ibrahim-requirements.txt' +
        ' && pip install -r /tmp/ibrahim-requirements.txt'
      )
    case 'poetry':
      return 'pip install poetry && poetry config virtualenvs.create false && poetry install --no-interaction --no-root'
    case 'pipenv':
      // --deploy refuses a lock that is out of date, which needs a lock to exist
      return `pip install pipenv && pipenv install --system${has('Pipfile.lock') ? ' --deploy' : ''}`
    case 'pip':
      return has('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install .'
    default:
      return null
  }
}

const moduleOf = (file: string): string => file.replace(/(?:\/__init__)?\.py$/, '').replace(/\//g, '.')

export interface PythonEntry {
  startCommand: string
  /** what was read, for the detection's evidence list */
  evidence: string
}

/**
 * The start command for the module that actually holds the application.
 *
 * A rule can only guess `main:app`. The file says: `app = FastAPI()` names both
 * the module and the variable, and a `create_app()` factory is started as one.
 * Null when nothing readable was found, and the rule's guess stands.
 */
export function pythonEntry(framework: string, files: Map<string, string | null>, port: number): PythonEntry | null {
  if (framework === 'django') {
    // manage.py names the settings module; the WSGI module sits beside it
    const pkg = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+?)\.settings/.exec(files.get('manage.py') ?? '')?.[1]
    return pkg
      ? { startCommand: `gunicorn --bind 0.0.0.0:${port} ${pkg}.wsgi`, evidence: `manage.py → ${pkg}.settings` }
      : null
  }
  if (framework === 'python') {
    const file = ['main.py', 'app.py'].find((f) => files.get(f) != null)
    return file ? { startCommand: `python ${file}`, evidence: file } : null
  }
  const asgi = framework === 'fastapi' || framework === 'litestar'
  const ctor = framework === 'fastapi' ? 'FastAPI' : framework === 'litestar' ? 'Litestar' : framework === 'flask' ? 'Flask' : null
  if (!ctor) return null
  for (const file of PYTHON_ENTRY_FILES) {
    const text = files.get(file)
    if (!text?.includes(`${ctor}(`)) continue
    const module = moduleOf(file)
    const variable = new RegExp(`^(\\w+)\\s*(?::[^=\\n]+)?=\\s*(?:\\w+\\.)?${ctor}\\(`, 'm').exec(text)?.[1]
    const factory = /^def\s+(create_app|make_app|get_app)\s*\(/m.exec(text)?.[1]
    if (!variable && !factory) continue
    const evidence = `${file} → ${variable ? `${variable} = ${ctor}()` : `${factory}()`}`
    if (asgi) {
      const target = variable ? `${module}:${variable}` : `${module}:${factory} --factory`
      return { startCommand: `uvicorn ${target} --host 0.0.0.0 --port ${port}`, evidence }
    }
    const target = variable ? `${module}:${variable}` : `'${module}:${factory}()'`
    return { startCommand: `gunicorn --bind 0.0.0.0:${port} ${target}`, evidence }
  }
  return null
}

/** A start command that is plainly a Python process — what a host recipe keys on. */
export const isPythonStart = (start: string | null | undefined): boolean =>
  /^\s*(?:python[\d.]*|uvicorn|gunicorn|hypercorn|daphne|celery|flask|streamlit|fastapi)\s/.test(start ?? '')
