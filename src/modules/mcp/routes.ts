import { randomUUID } from 'node:crypto'
import { filterToolsByAccess } from '../assistant/tool-modules.js'
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { deploymentToolLimits, runTool } from '../assistant/executor.js'
import { createActionRequest } from '../assistant/action-requests.js'
import type { AssistantActionTool } from '../assistant/actions.js'
import { toolsFor, type AssistantTool } from '../assistant/tools.js'

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc?: string
  id?: JsonRpcId
  method?: string
  params?: unknown
}

const MCP_PROTOCOL_VERSION = '2025-06-18'
const MCP_SERVER_INFO = { name: 'ibrahim-service', version: '0.1.0' }
const TOOL_PAGE_SIZE = 50

const requestSchema = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
})

const toolListParamsSchema = z.object({ cursor: z.string().optional() }).optional()
const toolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.unknown()).optional(),
})

const tokenHasScope = (req: FastifyRequest, scope: string): boolean => {
  if (req.auth?.kind !== 'token') return true
  const scopes = req.auth.scopes ?? []
  const [domain] = scope.split(':')
  return scopes.includes(scope) || scopes.includes(`${domain}:*`)
}

const mcpTools = (req: FastifyRequest): AssistantTool<never>[] => {
  const canWrite = tokenHasScope(req, 'write:assistant')
  // docs/TEAMS.md §6.3 — and only the modules this caller may use
  return filterToolsByAccess(toolsFor(req.memberRole ?? 'viewer'), req.access).filter((tool) => tool.risk === 'read' || canWrite)
}

const rpcResult = (id: JsonRpcId | undefined, result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result })

const rpcError = (
  id: JsonRpcId | undefined,
  code: number,
  message: string,
  data?: Record<string, unknown>,
) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data ? { data } : {}) },
})

const titleFor = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (s) => s.toUpperCase())

const encodeCursor = (offset: number): string => Buffer.from(String(offset), 'utf8').toString('base64url')

const decodeCursor = (cursor: string | undefined): number => {
  if (!cursor) return 0
  const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'))
  return Number.isInteger(decoded) && decoded >= 0 ? decoded : 0
}

async function handleMcpRequest(req: FastifyRequest, message: JsonRpcRequest): Promise<unknown | null> {
  const parsed = requestSchema.safeParse(message)
  if (!parsed.success) return rpcError(message.id, -32600, 'Invalid Request')

  const { id, method, params } = parsed.data
  const isNotification = id === undefined

  try {
    if (method === 'notifications/initialized') return null

    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      })
    }

    if (method === 'ping') return rpcResult(id, {})

    if (method === 'tools/list') {
      const listParams = toolListParamsSchema.parse(params)
      const tools = mcpTools(req)
      const offset = decodeCursor(listParams?.cursor)
      const page = tools.slice(offset, offset + TOOL_PAGE_SIZE)
      const nextOffset = offset + page.length
      return rpcResult(id, {
        tools: page.map((tool) => ({
          name: tool.name,
          title: titleFor(tool.name),
          description: tool.description,
          inputSchema: tool.parameters,
          annotations: {
            readOnlyHint: tool.risk === 'read',
            destructiveHint: tool.risk === 'dangerous',
          },
        })),
        ...(nextOffset < tools.length ? { nextCursor: encodeCursor(nextOffset) } : {}),
      })
    }

    if (method === 'tools/call') {
      const callParams = toolCallParamsSchema.parse(params)
      const started = Date.now()
      const limits = deploymentToolLimits()
      const executed = await runTool(
        {
          ctx: {
            workspaceId: req.workspaceId!,
            userId: req.auth!.userId,
            role: req.memberRole ?? 'viewer',
          },
          tools: mcpTools(req),
          limits,
          propose: async ({ tool, input }) => {
            const row = await createActionRequest({
              workspaceId: req.workspaceId!,
              sessionId: randomUUID(),
              tool: tool as unknown as AssistantActionTool<never>,
              input,
              createdBy: req.auth!.userId,
            })
            return { id: row.id, title: row.title }
          },
        },
        {
          id: `mcp_${Date.now()}`,
          name: callParams.name,
          arguments: callParams.arguments ?? {},
        },
        limits.maxOutputBytes,
      )
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth!.userId,
        action: 'mcp.tool_call',
        resourceType: 'mcp_tool_call',
        resourceId: callParams.name,
        metadata: {
          name: executed.run.name,
          risk: executed.run.risk,
          status: executed.run.status,
          durationMs: Date.now() - started,
          error: executed.run.error ?? null,
          input: executed.run.input,
        },
        ip: req.ip,
      })
      return rpcResult(id, {
        content: [{ type: 'text', text: executed.encoded }],
        isError: executed.run.status === 'failed',
      })
    }
  } catch (err) {
    if (err instanceof z.ZodError) {
      return rpcError(id, -32602, 'Invalid params', { issues: err.issues })
    }
    throw err
  }

  return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`)
}

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  const inferWorkspaceFromToken: preHandlerHookHandler = async (req) => {
    if (!req.workspaceId && req.auth?.kind === 'token' && req.auth.tokenWorkspaceId) {
      req.workspaceId = req.auth.tokenWorkspaceId
    }
  }
  const read: preHandlerHookHandler[] = [inferWorkspaceFromToken, app.requireRole('viewer'), app.requireScope('read:assistant')]

  app.post('/mcp', { preHandler: read }, async (req, reply) => {
    const body = req.body
    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map((message) => handleMcpRequest(req, message)))).filter(
        (result) => result !== null,
      )
      if (results.length === 0) return reply.code(204).send()
      return results
    }
    const result = await handleMcpRequest(req, body as JsonRpcRequest)
    if (result === null) return reply.code(204).send()
    return result
  })
}
