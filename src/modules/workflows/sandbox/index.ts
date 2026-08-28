import type { WorkflowTransform } from '../schemas.js'
import { runNodeTransform } from './node.js'
import { runPythonTransform } from './python.js'
import type { SandboxRequest } from './types.js'

export { SandboxError } from './types.js'
export type { SandboxRequest } from './types.js'

export function runTransform(transform: WorkflowTransform, req: SandboxRequest): Promise<unknown> {
  return transform.language === 'python' ? runPythonTransform(req) : runNodeTransform(req)
}
