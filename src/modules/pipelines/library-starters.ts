import { errors } from '../../lib/errors.js'
import { versionFromSource, type LibraryInput } from './library.js'

/**
 * docs/CI_GAPS.md G8 — the starter library. A new workspace's library is empty,
 * so somebody new to the platform faces a YAML editor before they can reuse
 * anything. These are ready-made items they can ADD to their own library in one
 * click.
 *
 * Definitions in code, the pipeline/dashboard-template precedent: no table, no
 * per-workspace state. Adding one creates an ordinary `ws/<name>` item through
 * the same `createItem` a hand-written item goes through, so it is versioned,
 * pinned, diffed and delete-guarded like any other, and the workspace OWNS it —
 * there is no second, read-only namespace for the resolver to learn about, and
 * changing a starter here never changes a build that already pinned the copy.
 *
 * Each is written as the YAML the library editor takes, so what a person sees
 * after adding it is exactly what was written here. Shell commands are spelled
 * out rather than hidden behind a built-in: a starter is something to read and
 * then make your own. `test/pipelines-library-starters.test.ts` proves every one
 * publishes.
 */
export interface LibraryStarter {
  id: string
  /** the library name it is added under (`ws/<name>`) unless the caller picks another */
  name: string
  kind: 'step' | 'job'
  /** for the picker, in plain words */
  title: string
  summary: string
  /** who it is for — "Node.js apps", "any app" */
  audience: string
  source: string
}

export const LIBRARY_STARTERS: LibraryStarter[] = [
  {
    id: 'node-check',
    name: 'node-check',
    kind: 'step',
    title: 'Check a Node.js app',
    summary: 'Installs what the app needs, runs its lint script if it has one, then its tests.',
    audience: 'Node.js apps',
    source: `inputs:
  - name: dir
    type: string
    default: "."
    description: The folder the app lives in, from the top of the repository
  - name: testScript
    type: string
    default: test
    description: The package.json script that runs the tests
steps:
  - name: Install what the app needs
    run: cd \${{ inputs.dir }} && npm ci
  - name: Check the code style
    run: cd \${{ inputs.dir }} && npm run lint --if-present
  - name: Run the tests
    run: cd \${{ inputs.dir }} && npm run \${{ inputs.testScript }}
`,
  },
  {
    id: 'python-check',
    name: 'python-check',
    kind: 'step',
    title: 'Check a Python app',
    summary: 'Installs requirements.txt, runs pytest and keeps the test results on the build.',
    audience: 'Python apps',
    source: `inputs:
  - name: dir
    type: string
    default: "."
    description: The folder the app lives in, from the top of the repository
steps:
  - name: Install what the app needs
    run: |
      cd \${{ inputs.dir }}
      pip install --quiet -r requirements.txt
      pip install --quiet pytest
  - name: Run the tests
    run: cd \${{ inputs.dir }} && python -m pytest --junitxml=test-results.xml
  - name: Collect the test results
    uses: test-report
    with:
      path: \${{ inputs.dir }}/test-results.xml
`,
  },
  {
    id: 'go-check',
    name: 'go-check',
    kind: 'step',
    title: 'Check a Go app',
    summary: 'Looks for common mistakes with go vet, then runs every test.',
    audience: 'Go apps',
    source: `inputs:
  - name: dir
    type: string
    default: "."
    description: The folder with go.mod, from the top of the repository
steps:
  - name: Look for common mistakes
    run: cd \${{ inputs.dir }} && go vet ./...
  - name: Run the tests
    run: cd \${{ inputs.dir }} && go test ./...
`,
  },
  {
    id: 'security-check',
    name: 'security-check',
    kind: 'step',
    title: 'Check for security problems',
    summary: 'Scans the libraries the app uses for known vulnerabilities, and the repository for passwords or keys committed by mistake.',
    audience: 'Any app',
    source: `inputs:
  - name: stopAt
    type: string
    default: high
    description: "Stop the build at a problem this serious: critical, high, medium, low — or none to only report"
steps:
  - name: Check the libraries the app uses
    uses: scan
    with:
      kind: dependencies
      failOn: \${{ inputs.stopAt }}
  - name: Check for passwords and keys in the code
    uses: scan
    with:
      kind: secrets
      failOn: \${{ inputs.stopAt }}
`,
  },
  {
    id: 'test-results',
    name: 'test-results',
    kind: 'step',
    title: 'Keep the test results',
    summary: 'Reads the JUnit XML your test command wrote, so failing tests are listed on the build and in CI health.',
    audience: 'Any app whose tests write JUnit XML',
    source: `inputs:
  - name: path
    type: string
    required: true
    description: Where the report files are, for example reports/*.xml
steps:
  - name: Collect the test results
    uses: test-report
    with:
      path: \${{ inputs.path }}
`,
  },
  {
    id: 'node-test-job',
    name: 'node-test-job',
    kind: 'job',
    title: 'Node.js test stage',
    summary: 'A whole stage: gets the code, installs, runs the tests on the Node.js version you pick.',
    audience: 'Node.js apps',
    source: `inputs:
  - name: node
    type: number
    default: 20
    description: Node.js version — 18, 20 or 22
  - name: dir
    type: string
    default: "."
    description: The folder the app lives in, from the top of the repository
job:
  name: Test
  runsOn: node-\${{ inputs.node }}
  steps:
    - name: Get the latest code
      uses: checkout
    - name: Install what the app needs
      run: cd \${{ inputs.dir }} && npm ci
    - name: Run the tests
      run: cd \${{ inputs.dir }} && npm test
`,
  },
]

export function findStarter(id: string): LibraryStarter {
  const starter = LIBRARY_STARTERS.find((s) => s.id === id)
  if (!starter) throw errors.notFound('Library starter', id)
  return starter
}

/** A starter for the picker: its parsed inputs, so the form can be drawn, and its YAML, so it can be read first. */
export function serializeStarter(s: LibraryStarter, installedNames: Set<string>) {
  const { inputs } = versionFromSource(s.source)
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    title: s.title,
    summary: s.summary,
    audience: s.audience,
    inputs: inputs as LibraryInput[],
    /** the workspace already has an item under this name — usually because it added this starter */
    installed: installedNames.has(s.name),
    source: s.source,
  }
}
