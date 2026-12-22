import { matchesGlob } from './path-filters.js'
import { matchesPattern } from './schemas.js'

/**
 * docs/CI_GAPS.md G9 — `if:` on steps and jobs, over a small CLOSED language.
 *
 *   branch == 'main'                 tag != ''              trigger == 'pr'
 *   env.DEPLOY_DOCS == 'true'        changed('docs/**')     !failure()
 *   success() · failure() · always() combined with  &&  ||  !  ( )
 *
 * Nothing else: no arithmetic, no member access beyond `env.NAME`, no
 * user-defined functions. A general expression language becomes a programming
 * language nobody can audit (CI_GAPS §4), and these are what pipelines actually
 * branch on. GitHub's spellings of the same values — `github.ref`,
 * `github.ref_name`, `github.event_name` — read the same data, so a pasted
 * workflow keeps its conditions.
 *
 * A comparison against a literal containing `*` is a glob, the way branch rules
 * already read everywhere in this product (`branch == 'release/*'`).
 *
 * Without a status function a condition is ANDed with `success()` — the GitHub
 * rule: `if: branch == 'main'` never resurrects a step after a failure.
 */

export class ConditionError extends Error {}

type Operand = { k: 'ref'; name: string } | { k: 'lit'; v: string } | { k: 'call'; name: string; args: string[] }
export type ConditionNode =
  | { k: 'or' | 'and'; a: ConditionNode; b: ConditionNode }
  | { k: 'not'; x: ConditionNode }
  | { k: 'eq' | 'ne'; a: Operand; b: Operand }
  | Operand

export const STATUS_FUNCTIONS = new Set(['success', 'failure', 'always'])
const FUNCTIONS = new Set([...STATUS_FUNCTIONS, 'changed'])
const REFS = new Set(['branch', 'tag', 'trigger', 'github.ref', 'github.ref_name', 'github.event_name', 'github.head_ref'])
const ENV_REF = /^env\.[A-Za-z_][A-Za-z0-9_]*$/
/** identifiers a condition on a shipping step may read — see `checkCondition` */
const SHIPPING_REFS = new Set(['branch', 'tag', 'trigger', 'github.ref', 'github.ref_name', 'github.event_name'])
export const MAX_CONDITION_LENGTH = 500

type Token = { t: 'id' | 'str' | 'op'; v: string; at: number }

function tokenize(src: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const two = src.slice(i, i + 2)
    if (two === '==' || two === '!=' || two === '&&' || two === '||') {
      out.push({ t: 'op', v: two, at: i })
      i += 2
      continue
    }
    if ('!(),'.includes(ch)) {
      out.push({ t: 'op', v: ch, at: i })
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      let value = ''
      for (;;) {
        if (j >= src.length) throw new ConditionError(`unterminated string at column ${i + 1}`)
        // a doubled quote is a literal quote, the YAML/GitHub convention; no backslash escapes
        if (src[j] === ch && src[j + 1] === ch) {
          value += ch
          j += 2
          continue
        }
        if (src[j] === ch) break
        value += src[j]
        j++
      }
      out.push({ t: 'str', v: value, at: i })
      i = j + 1
      continue
    }
    const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i))
    if (id) {
      out.push({ t: 'id', v: id[0], at: i })
      i += id[0].length
      continue
    }
    throw new ConditionError(`unexpected "${ch}" at column ${i + 1}`)
  }
  return out
}

/** Parse a condition, `${{ … }}` wrapper optional. Throws ConditionError naming what is wrong. */
export function parseCondition(text: string): ConditionNode {
  if (text.length > MAX_CONDITION_LENGTH) throw new ConditionError(`a condition is at most ${MAX_CONDITION_LENGTH} characters`)
  const src = text.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim()
  if (!src) throw new ConditionError('the condition is empty')
  const tokens = tokenize(src)
  let pos = 0
  const peek = (): Token | undefined => tokens[pos]
  const take = (v?: string): Token => {
    const tok = tokens[pos]
    if (!tok || (v !== undefined && tok.v !== v)) {
      throw new ConditionError(tok ? `expected "${v}" at column ${tok.at + 1}, found "${tok.v}"` : `expected "${v ?? 'a value'}" at the end`)
    }
    pos++
    return tok
  }

  const operand = (): Operand => {
    const tok = peek()
    if (!tok) throw new ConditionError('expected a value at the end')
    if (tok.t === 'str') {
      pos++
      return { k: 'lit', v: tok.v }
    }
    if (tok.t !== 'id') throw new ConditionError(`expected a value at column ${tok.at + 1}, found "${tok.v}"`)
    pos++
    if (peek()?.v === '(') {
      if (!FUNCTIONS.has(tok.v)) {
        throw new ConditionError(`unknown function ${tok.v}() — use success(), failure(), always() or changed('glob')`)
      }
      take('(')
      const args: string[] = []
      while (peek() && peek()!.v !== ')') {
        const arg = take()
        if (arg.t !== 'str') throw new ConditionError(`${tok.v}() takes quoted strings, not "${arg.v}"`)
        args.push(arg.v)
        if (peek()?.v === ',') take(',')
      }
      take(')')
      if (STATUS_FUNCTIONS.has(tok.v) && args.length > 0) throw new ConditionError(`${tok.v}() takes no arguments`)
      if (tok.v === 'changed' && args.length === 0) throw new ConditionError("changed() needs at least one glob, e.g. changed('src/**')")
      return { k: 'call', name: tok.v, args }
    }
    if (tok.v === 'true' || tok.v === 'false') return { k: 'lit', v: tok.v === 'true' ? 'true' : '' }
    if (!REFS.has(tok.v) && !ENV_REF.test(tok.v)) {
      throw new ConditionError(`unknown name "${tok.v}" — use branch, tag, trigger, env.NAME or github.ref / ref_name / event_name`)
    }
    return { k: 'ref', name: tok.v }
  }

  const comparison = (): ConditionNode => {
    if (peek()?.v === '!') {
      take('!')
      return { k: 'not', x: comparison() }
    }
    if (peek()?.v === '(') {
      take('(')
      const inner = or()
      take(')')
      return inner
    }
    const a = operand()
    const op = peek()?.v
    if (op === '==' || op === '!=') {
      take(op)
      return { k: op === '==' ? 'eq' : 'ne', a, b: operand() }
    }
    return a
  }
  const and = (): ConditionNode => {
    let node = comparison()
    while (peek()?.v === '&&') {
      take('&&')
      node = { k: 'and', a: node, b: comparison() }
    }
    return node
  }
  const or = (): ConditionNode => {
    let node = and()
    while (peek()?.v === '||') {
      take('||')
      node = { k: 'or', a: node, b: and() }
    }
    return node
  }

  const root = or()
  if (pos < tokens.length) throw new ConditionError(`unexpected "${tokens[pos]!.v}" at column ${tokens[pos]!.at + 1}`)
  return root
}

/** Every reference and function a condition reads. */
export function conditionUses(node: ConditionNode): { refs: Set<string>; functions: Set<string> } {
  const refs = new Set<string>()
  const functions = new Set<string>()
  const walk = (n: ConditionNode): void => {
    switch (n.k) {
      case 'or':
      case 'and':
        walk(n.a)
        walk(n.b)
        return
      case 'not':
        walk(n.x)
        return
      case 'eq':
      case 'ne':
        walk(n.a)
        walk(n.b)
        return
      case 'ref':
        refs.add(n.name)
        return
      case 'call':
        functions.add(n.name)
        return
      default:
        return
    }
  }
  walk(node)
  return { refs, functions }
}

/**
 * Write-time check. `restricted` is a step or job that SHIPS (or a gating scan,
 * which may not carry a condition at all — see the schema): it may only narrow
 * by branch, tag or trigger, so "deploy only from main" works and "deploy even
 * on failure" — or "deploy when this env var says so" — never does.
 */
export function checkCondition(text: string, restricted: false | 'shipping'): string | null {
  let node: ConditionNode
  try {
    node = parseCondition(text)
  } catch (err) {
    return `invalid condition: ${(err as Error).message}`
  }
  if (!restricted) return null
  const { refs, functions } = conditionUses(node)
  const status = [...functions].filter((f) => STATUS_FUNCTIONS.has(f))
  if (status.length > 0) return `a step that ships cannot use ${status.map((f) => `${f}()`).join(', ')} — it only ever runs after everything before it succeeded`
  if (functions.has('changed')) return 'a step that ships cannot depend on changed() — narrow it by branch, tag or trigger'
  const other = [...refs].filter((r) => !SHIPPING_REFS.has(r))
  if (other.length > 0) return `a step that ships may only test branch, tag or trigger, not ${other.join(', ')}`
  return null
}

export interface ConditionContext {
  /** null on a tag build */
  branch: string | null
  /** null unless this is a tag build */
  tag: string | null
  /** push · pr · tag · manual · schedule */
  trigger: string
  env: Record<string, string>
  /** null = the changed-file list is unknown, which reads as "changed" (the safe direction: run) */
  changedFiles: string[] | null
  /** for a step: an earlier step in the job failed. For a job: a job it needs failed or was canceled. */
  failed: boolean
}

const GH_EVENT: Record<string, string> = { pr: 'pull_request', manual: 'workflow_dispatch' }
const TRIGGER_ALIAS: Record<string, string> = { pull_request: 'pr', pull_request_target: 'pr', workflow_dispatch: 'manual' }
const TRIGGERISH = new Set(['trigger', 'github.event_name'])

function refValue(name: string, ctx: ConditionContext): string {
  switch (name) {
    case 'branch':
    case 'github.ref_name':
      return name === 'github.ref_name' ? (ctx.tag ?? ctx.branch ?? '') : (ctx.branch ?? '')
    case 'github.head_ref':
      return ctx.trigger === 'pr' ? (ctx.branch ?? '') : ''
    case 'tag':
      return ctx.tag ?? ''
    case 'trigger':
      return ctx.trigger
    case 'github.event_name':
      return GH_EVENT[ctx.trigger] ?? ctx.trigger
    case 'github.ref':
      return ctx.tag ? `refs/tags/${ctx.tag}` : ctx.branch ? `refs/heads/${ctx.branch}` : ''
    default:
      return ctx.env[name.slice('env.'.length)] ?? ''
  }
}

function operandValue(o: Operand, ctx: ConditionContext): string | boolean {
  if (o.k === 'lit') return o.v
  if (o.k === 'ref') return refValue(o.name, ctx)
  switch (o.name) {
    case 'success':
      return !ctx.failed
    case 'failure':
      return ctx.failed
    case 'always':
      return true
    default:
      // changed()
      return ctx.changedFiles === null || ctx.changedFiles.some((f) => o.args.some((g) => matchesGlob(g, f)))
  }
}

const truthy = (v: string | boolean): boolean => (typeof v === 'boolean' ? v : v !== '')

function equals(a: Operand, b: Operand, ctx: ConditionContext): boolean {
  const triggerish = (a.k === 'ref' && TRIGGERISH.has(a.name)) || (b.k === 'ref' && TRIGGERISH.has(b.name))
  const norm = (v: string | boolean): string => {
    const s = String(v)
    return triggerish ? (TRIGGER_ALIAS[s] ?? s) : s
  }
  const left = norm(operandValue(a, ctx))
  const right = norm(operandValue(b, ctx))
  // a literal with `*` is a glob over the other side, the branch-rule spelling
  if (b.k === 'lit' && b.v.includes('*')) return matchesPattern(b.v, left)
  if (a.k === 'lit' && a.v.includes('*')) return matchesPattern(a.v, right)
  return left === right
}

function evaluate(node: ConditionNode, ctx: ConditionContext): boolean {
  switch (node.k) {
    case 'or':
      return evaluate(node.a, ctx) || evaluate(node.b, ctx)
    case 'and':
      return evaluate(node.a, ctx) && evaluate(node.b, ctx)
    case 'not':
      return !evaluate(node.x, ctx)
    case 'eq':
      return equals(node.a, node.b, ctx)
    case 'ne':
      return !equals(node.a, node.b, ctx)
    default:
      return truthy(operandValue(node, ctx))
  }
}

/**
 * Should this run? A condition with no status function is ANDed with
 * `success()`. A condition that does not parse (a stored definition from before
 * the check existed) is false — a step nobody can read the rule for does not run.
 */
export function conditionHolds(text: string, ctx: ConditionContext): boolean {
  let node: ConditionNode
  try {
    node = parseCondition(text)
  } catch {
    return false
  }
  const { functions } = conditionUses(node)
  const hasStatus = [...functions].some((f) => STATUS_FUNCTIONS.has(f))
  if (!hasStatus && ctx.failed) return false
  return evaluate(node, ctx)
}

/** Whether a condition decides for itself what a failure means (success() / failure() / always()). */
export function conditionHasStatus(text: string): boolean {
  try {
    return [...conditionUses(parseCondition(text)).functions].some((f) => STATUS_FUNCTIONS.has(f))
  } catch {
    return false
  }
}

/** `if: always()` exactly — what the shipped `always` flag already means. */
export const isAlwaysOnly = (text: unknown): boolean => /^\s*(\$\{\{\s*)?always\(\s*\)(\s*\}\})?\s*$/.test(String(text ?? ''))
