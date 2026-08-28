import type { OutgoingHttpHeaders } from 'node:http'
import type { FastifyReply } from 'fastify'

/**
 * Open an SSE response on a hijacked reply.
 *
 * `reply.hijack()` hands the socket over to us, and `reply.raw.writeHead()` sends
 * exactly the headers it is given — anything a plugin put on the fastify reply with
 * `reply.header()` is still sitting there unsent. CORS is the one that bites: a
 * cross-origin stream then fails the browser's access-control check with no useful
 * error, while every *failure* path on the same route looks correct, because those
 * return through fastify and keep their headers.
 *
 * So: replay whatever is on the reply, then put the stream's own headers last.
 */
export function writeSseHead(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    ...(reply.getHeaders() as OutgoingHttpHeaders),
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no', // nginx: do not buffer the stream
  })
}
