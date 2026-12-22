import { describe, expect, it } from 'vitest'
import { detectRepo } from '../src/modules/applications/detect.js'
import { BUILTIN_FAILURE_RULES } from '../src/modules/applications/explain.rules.js'
import { pythonMinor, pythonVersionOf } from '../src/modules/applications/python.js'
import { recipeOf, scriptDeployScript } from '../src/modules/applications/recipes.js'
import { generateDockerfile, generatePipeline, runnerImageFor } from '../src/modules/applications/templates.js'
import type { GitProviderDriver } from '../src/modules/pipelines/providers.js'

/**
 * Python applications, end to end without a database: what detection reads off
 * a repository, what the build job and the image are made from, how a host runs
 * one, and what a failure is called.
 */

const driverFor = (files: Record<string, string>): GitProviderDriver =>
  ({ fetchFile: async (_repo: string, _ref: string, path: string) => files[path] ?? null }) as unknown as GitProviderDriver

const detect = (files: Record<string, string>, rootDir?: string) =>
  detectRepo(driverFor(files), 'acme/app', 'main', { rootDir })

describe('python version', () => {
  it('reads a version, and never pastes a constraint into an image tag', () => {
    expect(pythonVersionOf('3.11.4')).toBe('3.11')
    expect(pythonVersionOf('python-3.10.13')).toBe('3.10')
    expect(pythonVersionOf('==3.11.*')).toBe('3.11')
    expect(pythonVersionOf('~3.11')).toBe('3.11')
    expect(pythonVersionOf('~=3.11.0')).toBe('3.11')
    expect(pythonVersionOf('3')).toBeNull()
    expect(pythonVersionOf('2.7')).toBeNull()
    expect(pythonVersionOf('lts')).toBeNull()
    expect(pythonMinor(null)).toBe('3.12')
    expect(pythonMinor('nonsense')).toBe('3.12')
  })

  it('takes the default for an open lower bound, inside whatever ceiling was written', () => {
    expect(pythonVersionOf('>=3.9')).toBe('3.12')
    expect(pythonVersionOf('^3.10')).toBe('3.12')
    expect(pythonVersionOf('~=3.10')).toBe('3.12')
    expect(pythonVersionOf('>=3.10,<4.0')).toBe('3.12')
    expect(pythonVersionOf('>=3.13')).toBe('3.13')
    expect(pythonVersionOf('>=3.9,<3.12')).toBe('3.11')
    expect(pythonVersionOf('>=3.9, <=3.10')).toBe('3.10')
    expect(pythonVersionOf('<3.11')).toBe('3.10')
  })

  it('picks the build image and the runtime image from the same version', () => {
    expect(runnerImageFor('python')).toBe('python-3.12')
    expect(runnerImageFor('python', null, [], null, '3.11')).toBe('python-3.11')
    expect(runnerImageFor('python', null, [], null, '3.14')).toBe('python:3.14-bookworm')
    expect(runnerImageFor('python', null, [], null, '>=3.9,<3.11')).toBe('python:3.10-bookworm')
    expect(generateDockerfile('python', {}, '3.13').split('\n')[0]).toBe('FROM python:3.13-slim')
    expect(generateDockerfile('python', {}, null).split('\n')[0]).toBe('FROM python:3.12-slim')
  })
})

describe('python detection', () => {
  it('finds FastAPI in a Poetry project with no requirements file', async () => {
    const d = await detect({
      'pyproject.toml': '[tool.poetry]\nname = "api"\n[tool.poetry.dependencies]\npython = "~3.11"\nfastapi = "^0.115"\n',
      'poetry.lock': '# lock\n',
      'app/main.py': 'from fastapi import FastAPI\n\napi = FastAPI(title="x")\n',
    })
    expect(d.framework).toBe('fastapi')
    expect(d.packageManager).toBe('poetry')
    expect(d.installCommand).toContain('poetry install')
    expect(d.installCommand).toContain('--no-root')
    expect(d.pythonVersion).toBe('3.11')
    // the module and the variable the file actually uses, not `main:app`
    expect(d.startCommand).toBe('uvicorn app.main:api --host 0.0.0.0 --port 8000')
    expect(d.evidence).toContain('app/main.py → api = FastAPI()')
  })

  it('installs a uv project from its lock', async () => {
    const d = await detect({
      'pyproject.toml': '[project]\nname = "api"\nrequires-python = ">=3.13"\ndependencies = ["flask"]\n',
      'uv.lock': 'version = 1\n',
      '.python-version': '3.13\n',
      'app.py': 'from flask import Flask\n\ndef create_app():\n    return Flask(__name__)\n',
    })
    expect(d.framework).toBe('flask')
    expect(d.packageManager).toBe('uv')
    expect(d.installCommand).toContain('uv export --frozen')
    expect(d.pythonVersion).toBe('3.13')
    expect(d.startCommand).toBe("gunicorn --bind 0.0.0.0:5000 'app:create_app()'")
  })

  it('keeps pip for a requirements file and reads the WSGI module off manage.py', async () => {
    const d = await detect({
      'requirements.txt': 'Django==5.1\ngunicorn\n',
      'manage.py': "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
      'runtime.txt': 'python-3.10.13\n',
    })
    expect(d.framework).toBe('django')
    expect(d.installCommand).toBe('pip install -r requirements.txt')
    expect(d.startCommand).toBe('gunicorn --bind 0.0.0.0:8000 shop.wsgi')
    expect(d.pythonVersion).toBe('3.10')
  })

  it('names the right installer for Pipenv and for a bare pyproject', async () => {
    const pipenv = await detect({ Pipfile: '[packages]\nflask = "*"\n[requires]\npython_version = "3.11"\n', 'Pipfile.lock': '{}' })
    expect(pipenv.framework).toBe('flask')
    expect(pipenv.installCommand).toBe('pip install pipenv && pipenv install --system --deploy')
    expect(pipenv.pythonVersion).toBe('3.11')
    const bare = await detect({ 'pyproject.toml': '[project]\nname = "tool"\n', 'app.py': 'print("hi")\n' })
    expect(bare.framework).toBe('python')
    expect(bare.installCommand).toBe('pip install .')
    expect(bare.startCommand).toBe('python app.py')
    expect(bare.pythonVersion).toBeNull()
  })

  it('detects a Litestar application and starts it with uvicorn', async () => {
    const d = await detect({
      'requirements.txt': 'litestar==2.16.0\nlitestar-htmx==0.5.0\nuvicorn==0.35.0\n',
      'main.py': 'from litestar import Litestar\n\napp = Litestar(\n    route_handlers=[],\n)\n',
    })
    expect(d.framework).toBe('litestar')
    expect(d.needsReview).toBe(false)
    expect(d.startCommand).toBe('uvicorn main:app --host 0.0.0.0 --port 8000')
  })

  it('leaves the rule’s guess alone when no entry file can be read', async () => {
    const d = await detect({ 'requirements.txt': 'fastapi\nuvicorn\n' })
    expect(d.startCommand).toBe('uvicorn main:app --host 0.0.0.0 --port 8000')
  })
})

describe('python image', () => {
  it('runs the reviewed install command and lets it fail the build', () => {
    const file = generateDockerfile('python', { installCommand: 'pip install poetry && poetry install --no-root' }, '3.11')
    expect(file).toContain('RUN pip install poetry && poetry install --no-root')
    expect(file).not.toContain('|| true')
    expect(file).toContain('PYTHONUNBUFFERED=1')
  })

  it('still builds a standard-library application with nothing to install', () => {
    const file = generateDockerfile('python', {}, null)
    expect(file).toContain('RUN if [ -f requirements.txt ]; then pip install -r requirements.txt; fi')
    expect(file).toContain('EXPOSE 8000')
    expect(file.split('\n').at(-1)).toBe('CMD python main.py')
  })

  it('threads the chosen version through the generated pipeline', () => {
    const { definition } = generatePipeline('simple', {
      imageRef: 'reg/ws/api:{version}',
      config: { installCommand: 'pip install -r requirements.txt', startCommand: 'uvicorn main:app', pythonVersion: '3.13' },
      detected: { language: 'python', pythonVersion: '3.11' },
      environment: 'production',
      branches: ['main'],
      rootDir: '',
    })
    const text = JSON.stringify(definition)
    // the reviewed config outranks detection, in the job and in the image
    expect(text).toContain('python-3.13')
    expect(text).toContain('FROM python:3.13-slim')
    expect(text).not.toContain('3.11')
  })
})

describe('python on a host', () => {
  const cfg = { startCommand: 'uvicorn main:app --port 8000', port: 8000, pythonVersion: '3.11' }

  it('defaults a python start command to the venv recipe', () => {
    expect(recipeOf(cfg)).toBe('python_venv')
    expect(recipeOf({ startCommand: 'python3 worker.py' })).toBe('python_venv')
    expect(recipeOf({ startCommand: 'node server.js' })).toBe('pm2')
    expect(recipeOf({ startCommand: 'java -jar app.jar' })).toBe('java_jar')
    // a named recipe is never second-guessed
    expect(recipeOf({ ...cfg, scriptRecipe: 'pm2' })).toBe('pm2')
  })

  it('activates the venv inside the command a login shell runs', () => {
    const script = scriptDeployScript('python_venv', { slug: 'api', cfg })
    expect(script).toContain('command -v python3.11 || command -v python3')
    expect(script).toContain('"$py" -m venv "$dir/venv"')
    expect(script).toContain(`/bin/sh -lc '. '\\''/opt/ibrahim/api/venv/bin/activate'\\'' && uvicorn main:app --port 8000'`)
    expect(script).toContain('PORT="8000"')
    expect(script).toContain('python3 is not installed on this host')
  })
})

describe('python failures', () => {
  const causeOf = (line: string): string | undefined =>
    [...BUILTIN_FAILURE_RULES]
      .sort((a, b) => b.priority - a.priority)
      .find((r) => new RegExp(r.matcher.pattern, r.matcher.flags ?? '').test(line))?.cause

  it('names the cause instead of "crashed on start"', () => {
    expect(causeOf("ERROR: Package 'x' requires a different Python: 3.9.2 not in '>=3.10'")).toBe('python_version_mismatch')
    expect(causeOf("ERROR: Could not open requirements file: [Errno 2] No such file or directory: 'requirements.txt'")).toBe(
      'python_install_misconfigured',
    )
    expect(causeOf('error: externally-managed-environment')).toBe('python_host_pip_refused')
    expect(causeOf('/bin/sh: 1: uvicorn: not found')).toBe('python_server_missing')
    expect(causeOf('ERROR:    Error loading ASGI app. Could not import module "main".')).toBe('python_app_not_found')
    expect(causeOf("ModuleNotFoundError: No module named 'requests'")).toBe('python_module_missing')
  })
})
