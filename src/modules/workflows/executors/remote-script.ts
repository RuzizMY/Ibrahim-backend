import type { ScriptPrepare } from '../schemas.js'
import type { TaskContext } from '../tasks/index.js'

/**
 * WORKFLOW_DAG W5 — running a `script` task somewhere that is not this process.
 *
 * Every remote executor (agent host, k8s Job, docker container) faces the same
 * three problems: get the code there, get the input there, get a structured
 * result back out of a stream that also carries the task's own prints. This
 * module solves them once.
 *
 * Transport is base64 inside a POSIX `sh` program. Not heredocs, not quoting:
 * base64 is `[A-Za-z0-9+/=]`, so no task code can terminate the wrapper, escape
 * into the shell, or collide with a delimiter. The result comes back on a line
 * prefixed with a control character, which a task's own stdout cannot forge by
 * accident.
 *
 * A `file` script (one already on the target) is the same program without the
 * wrapper: there is no code to ship and nothing to inject rows into, so the
 * input is written next to it and its path exported as `IBRAHIM_INPUT`. Such a
 * script hands data downstream by printing the marker itself, and since nobody
 * types a control character by hand the executors parse a file script's output
 * with `plainMarker` — the bare word `IBRAHIM_RESULT <json>` counts. A wrapped
 * script keeps the strict form, where its own prints cannot forge a result.
 */

export const RESULT_MARKER = 'IBRAHIM_RESULT '

/** Node runner: reads code + input files, runs the code as an async function body. */
const NODE_RUNNER = `
const fs = require('fs')
const marker = '\\u0001IBRAHIM_RESULT '
const code = fs.readFileSync(process.argv[2], 'utf8')
const input = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))
const fn = new Function('rows', 'ctx', 'return (async () => {' + code + '})()')
fn(input.rows, input.ctx).then(
  (result) => {
    process.stdout.write('\\n' + marker + JSON.stringify(result === undefined ? null : result) + '\\n')
    process.exit(0)
  },
  (err) => {
    process.stderr.write(String((err && err.stack) || err) + '\\n')
    process.exit(1)
  },
)
`

/** Python runner: same contract, same marker. */
const PYTHON_RUNNER = `
import json, sys
marker = "\\u0001IBRAHIM_RESULT "
code = open(sys.argv[1]).read()
payload = json.load(open(sys.argv[2]))
body = "\\n".join("    " + line for line in code.splitlines()) or "    pass"
scope = {}
exec(compile("def __task__(rows, ctx):\\n" + body + "\\n", "<task>", "exec"), scope)
result = scope["__task__"](payload["rows"], payload["ctx"])
sys.stdout.write("\\n" + marker + json.dumps(result) + "\\n")
`

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')

/** POSIX single-quoting — the only form with no escapes inside it at all. */
const q = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * The shell prologue. `venv` is spelled out rather than handed to the operator
 * as a command so the quoting and the `.` (not `source`, which is bash-only) are
 * ours; `command` is whatever they typed, run in the same shell so its exports
 * survive into the interpreter.
 */
function prepareLines(prepare: ScriptPrepare): string[] {
  switch (prepare.type) {
    case 'none':
      return []
    case 'venv':
      return [
        `if [ ! -f ${q(`${prepare.path.replace(/\/+$/, '')}/bin/activate`)} ]; then echo "no virtualenv at ${prepare.path}" >&2; exit 127; fi`,
        `. ${q(`${prepare.path.replace(/\/+$/, '')}/bin/activate`)}`,
      ]
    case 'command':
      return [prepare.run]
  }
}

export interface ScriptProgram {
  /** POSIX sh program — safe to hand to `sh -lc`, `run-script`, or a container entrypoint */
  shell: string
  /** what the interpreter is called; the executor reports it when it is missing */
  interpreter: string
  inputBytes: number
}

/**
 * Input travels INSIDE the program, so it is bounded on purpose. A task that
 * needs more than this should read a DataRef (W3) on the far side rather than
 * having a megabyte of rows shipped through a command envelope.
 */
export const MAX_REMOTE_INPUT_BYTES = 256 * 1024

export class RemoteInputTooLarge extends Error {
  constructor(bytes: number) {
    super(
      `input is ${bytes} bytes, over the ${MAX_REMOTE_INPUT_BYTES}-byte limit for a remote task — ` +
        'have the upstream task write a dataset and read it on the far side instead',
    )
    this.name = 'RemoteInputTooLarge'
  }
}

export function buildScriptProgram(ctx: TaskContext): ScriptProgram {
  const spec = ctx.spec.run
  if (spec.kind !== 'script') throw new Error('buildScriptProgram called with a non-script task')

  const payload = JSON.stringify({
    rows: ctx.rows,
    ctx: {
      runId: ctx.runId,
      workflowId: ctx.workflow.id,
      workspaceId: ctx.workspaceId,
      trigger: ctx.trigger,
      attempt: ctx.attempt,
      taskId: ctx.spec.id,
      mapIndex: ctx.mapIndex ?? null,
      item: ctx.item ?? null,
      payload: ctx.payload,
      tasks: ctx.inputs,
      refs: ctx.inputRefs,
    },
  })
  const inputBytes = Buffer.byteLength(payload, 'utf8')
  if (inputBytes > MAX_REMOTE_INPUT_BYTES) throw new RemoteInputTooLarge(inputBytes)

  const python = spec.language === 'python'
  const interpreter = python ? 'python3' : 'node'
  const runner = python ? PYTHON_RUNNER : NODE_RUNNER
  const ext = python ? 'py' : 'js'
  // both fields are schema defaults, so they are only absent on a spec built in
  // code (a compiled legacy row, a template) that predates them
  const source = spec.source ?? { type: 'inline' as const }
  const prepare = spec.prepare ?? { type: 'none' as const }
  const file = source.type === 'file' ? source : null

  // The interpreter check runs AFTER the prologue on purpose: a virtualenv (or
  // an `nvm use`) is frequently the thing that puts it on PATH in the first place.
  const invoke = file
    ? [interpreter, q(file.path), ...file.args.map(q)].join(' ')
    : `${interpreter} "$d/runner.${ext}" "$d/code.txt" "$d/input.json"`

  // `base64 -d` on GNU, `base64 -D` on BSD/macOS — try both rather than assuming
  const shell = [
    'set -eu',
    'd=$(mktemp -d)',
    'decode() { base64 -d 2>/dev/null || base64 -D; }',
    ...(file ? [] : [`printf %s '${b64(spec.code)}' | decode > "$d/code.txt"`]),
    `printf %s '${b64(payload)}' | decode > "$d/input.json"`,
    ...(file ? [] : [`printf %s '${b64(runner)}' | decode > "$d/runner.${ext}"`]),
    // a file script gets its input as a path, since nothing wraps it to hand it rows
    'IBRAHIM_INPUT="$d/input.json"',
    'export IBRAHIM_INPUT',
    ...prepareLines(prepare),
    `if ! command -v ${interpreter} >/dev/null 2>&1; then echo "${interpreter} is not on PATH for this task" >&2; exit 127; fi`,
    'set +e',
    invoke,
    'rc=$?',
    'set -e',
    'rm -rf "$d"',
    'exit $rc',
  ].join('\n')

  return { shell, interpreter, inputBytes }
}

export interface ParsedScriptOutput {
  /** the value the task returned, or undefined when it printed no marker */
  output: unknown
  hasOutput: boolean
  /** everything the task printed, marker line removed */
  logLines: string[]
}

/**
 * Split a remote stdout into "what the task returned" and "what the task said".
 * The last marker wins: a task that prints one, then loops and prints another,
 * meant the second.
 */
export function parseScriptOutput(stdout: string, opts: { plainMarker?: boolean } = {}): ParsedScriptOutput {
  // The control character is what stops a wrapped task's own prints from forging
  // a result. A script the operator wrote themselves cannot type one, so a FILE
  // script — and only a file script — may use the bare word instead.
  const marker = opts.plainMarker ? RESULT_MARKER.slice(1) : RESULT_MARKER
  const logLines: string[] = []
  let output: unknown
  let hasOutput = false
  for (const line of stdout.split('\n')) {
    const at = line.indexOf(marker)
    if (at >= 0) {
      const before = line.slice(0, at)
      if (before.trim().length > 0) logLines.push(before)
      try {
        output = JSON.parse(line.slice(at + marker.length))
        hasOutput = true
      } catch {
        logLines.push(line)
      }
      continue
    }
    if (line.trim().length > 0) logLines.push(line)
  }
  return { output, hasOutput, logLines }
}
