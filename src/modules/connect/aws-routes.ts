import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import {
  awsCallbackUrl,
  awsPrincipalArn,
  finishAwsConnect,
  pendingForToken,
  readPending,
  readPolicy,
  readTemplate,
  startAwsConnect,
  type AwsPending,
} from './aws.js'

/**
 * docs/CONNECT_APPS.md §4.7 — "Connect AWS" (CloudFormation, not OAuth).
 *
 *  - `GET  /connect/aws`                     viewer: is it set up here, and what it will ask for
 *  - `GET  /connect/aws/template`            viewer: the read-only template (no secret in it)
 *  - `POST /connect/aws/start`               editor: mint the external id + one-time token, give the stack link
 *  - `GET  /connect/aws/pending/:id`         the person who started it: waiting · connected · failed
 *  - `POST /connect/aws/pending/:id/role`    the same person: paste the stack's RoleArn output
 *  - `POST /connect/aws/callback`            the stack itself: `{ token, roleArn }` — no session
 */

const startBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    region: z.string().regex(/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/, 'not an AWS region'),
  })
  .strict()
const roleBody = z.object({ roleArn: z.string().trim().min(1).max(600) }).strict()
const callbackBody = z.object({ token: z.string().min(16).max(200), roleArn: z.string().min(1).max(600) })
const idParam = z.object({ id: z.string().max(40) })

const view = (p: AwsPending) => ({
  id: p.id,
  state: p.state,
  stackName: p.stackName,
  region: p.region,
  accountId: p.accountId,
  awsAccountId: p.awsAccountId,
  error: p.error,
})

export async function awsConnectRoutes(app: FastifyInstance): Promise<void> {
  const readGate = [app.requireRole('viewer')]
  const connectGate = [app.requireRole('editor')]

  app.get('/connect/aws', { preHandler: readGate }, async () => ({
    configured: Boolean(awsPrincipalArn()),
    principalArn: awsPrincipalArn() || null,
    quickCreate: Boolean(config.AWS_CONNECT_TEMPLATE_URL),
    callback: awsCallbackUrl() !== null,
    templatePath: '/connect/aws/template',
    policy: readPolicy(),
  }))

  app.get('/connect/aws/template', { preHandler: readGate }, async (_req, reply) => {
    reply.header('content-type', 'application/json; charset=utf-8')
    reply.header('content-disposition', 'attachment; filename="ibrahim-read.json"')
    return readTemplate()
  })

  app.post('/connect/aws/start', { preHandler: connectGate }, async (req) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Connect AWS is started in a browser by a signed-in person')
    const body = startBody.parse(req.body)
    const { pending, parameters, quickCreateUrl } = await startAwsConnect(app.redis, {
      workspaceId: req.workspaceId!,
      userId: req.auth.userId,
      name: body.name,
      region: body.region,
    })
    return { ...view(pending), parameters, quickCreateUrl, templatePath: '/connect/aws/template' }
  })

  async function ownPending(req: { params: unknown; auth?: { kind: string; userId: string } | null; workspaceId?: string | null }) {
    const { id } = idParam.parse(req.params)
    const p = await readPending(app.redis, id)
    // somebody else's connection reads exactly like an expired one
    if (!p || req.auth?.kind !== 'session' || p.userId !== req.auth.userId || p.workspaceId !== req.workspaceId) {
      throw errors.notFound('aws connection', id)
    }
    return p
  }

  app.get('/connect/aws/pending/:id', { preHandler: readGate }, async (req) => view(await ownPending(req)))

  app.post('/connect/aws/pending/:id/role', { preHandler: connectGate }, async (req) => {
    const p = await ownPending(req)
    const { roleArn } = roleBody.parse(req.body)
    return view(await finishAwsConnect(app.redis, p, roleArn, req.ip))
  })

  // Called by the stack's Lambda: the token is the only credential, and it names one
  // pending connection. A wrong token reads like an expired one.
  app.post('/connect/aws/callback', async (req, reply) => {
    const body = callbackBody.safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: { code: 'invalid_request', message: 'token and roleArn are required' } })
    const p = await pendingForToken(app.redis, body.data.token)
    if (!p) return reply.code(404).send({ error: { code: 'connect_state_expired', message: 'Unknown or expired connect token' } })
    try {
      const done = await finishAwsConnect(app.redis, p, body.data.roleArn, req.ip)
      return { ok: true, state: done.state }
    } catch (err) {
      // the failure is on the pending row for the screen; the Lambda only logs this
      const code = err instanceof AppError ? err.code : 'connect_failed'
      return reply.code(err instanceof AppError ? err.statusCode : 500).send({ error: { code, message: (err as Error).message } })
    }
  })
}
