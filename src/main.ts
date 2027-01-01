import express from 'express'
import { MongoClient } from 'mongodb'

import { createAgentClient } from './a2a.ts'
import { readConfig } from './config.ts'
import { createService } from './service.ts'

const { port, host, mongoUri, mongoDb, librechat, ...config } = readConfig()
const mongo = await new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 }).connect()
const app = express().disable('x-powered-by')
const service = await createService({ ...config, app, db: mongo.db(mongoDb), agent: createAgentClient(librechat) })
const server = app.listen(port, host, () => console.log(`${config.name}: ${config.publicUrl}`))

let closing = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(1), 10_000).unref()
  server.close()
  await service.stop()
  await mongo.close()
  process.exit(0)
})
