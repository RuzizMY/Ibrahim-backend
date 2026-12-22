import { afterAll, describe, expect, it } from 'vitest'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'

afterAll(async () => {
  await closeQueues()
})

describe('queue → worker (requires local redis)', () => {
  it('worker consumes a system-test job', async () => {
    const queue = getQueue('system-test')
    const consumed = new Promise<string>((resolve) => {
      const worker = createWorker('system-test', async (job) => {
        resolve(job.data.echo)
        await worker.close()
      })
    })
    await queue.add('t', {
      meta: { workspaceId: 'test-ws', enqueuedAt: new Date().toISOString() },
      echo: 'hello',
    })
    await expect(consumed).resolves.toBe('hello')
  }, 15000)
})
