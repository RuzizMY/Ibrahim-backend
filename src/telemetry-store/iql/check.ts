import type { IqlNode } from './ast.js'
import { checkMatch, isSlowPath, lookupField, resolveField, TEXT_FIELDS, type IqlSignal } from './fields.js'

/**
 * Validate a parsed query against the signal's field table and collect the warnings a
 * response carries. Runs before EITHER compiler, so "is this query allowed" has one answer
 * whichever store serves it; a compiler may assume its input passed here.
 */
export function checkIql(node: IqlNode, signal: IqlSignal): string[] {
  const warnings = new Set<string>()
  const visit = (n: IqlNode): void => {
    switch (n.type) {
      case 'and':
      case 'or':
        n.children.forEach(visit)
        return
      case 'not':
        visit(n.child)
        return
      case 'all':
        return
      case 'text':
        for (const name of TEXT_FIELDS[signal]) {
          const def = lookupField(signal, name)!
          if (isSlowPath(def, n.match)) warnings.add(`contains_unindexed:${name}`)
        }
        return
      case 'field': {
        const def = resolveField(signal, n.field, n.pos)
        checkMatch(def, n.match, n.pos)
        if (isSlowPath(def, n.match)) warnings.add(`contains_unindexed:${n.field}`)
        return
      }
      case 'range':
        checkMatch(resolveField(signal, n.field, n.pos), 'range', n.pos)
        return
      case 'exists':
        resolveField(signal, n.field, n.pos)
        return
    }
  }
  visit(node)
  return [...warnings]
}
