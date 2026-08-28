import { buildApp } from './app.js'
import { bindHost, config } from './config.js'
import { closeDb } from './db/index.js'
import { closeAssistantActions } from './modules/assistant/actions.js'
import { closeAssistantIndexer } from './modules/assistant/indexer.js'
import { bootstrapEventStore } from './events/index.js'
import { closeQueues } from './queue/index.js'

const app = await buildApp()

await bootstrapEventStore()

await app.listen({ port: config.PORT, host: bindHost })
app.log.info(`ibrahim api listening on ${bindHost}:${config.PORT}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    app.log.info({ signal }, 'shutting down')
    await app.close()
    // PLAN_9 N4/N6 — the assistant's own Redis handles are opened lazily on first
    // use, so the API process may or may not hold them; closing is a no-op if not
    closeAssistantIndexer()
    closeAssistantActions()
    await closeQueues()
    await closeDb()
    process.exit(0)
  })
}
