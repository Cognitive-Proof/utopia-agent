// Utopia Agent with MongoDB, real DIDComm, and a stand-in for LibreChat and its model.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { AddressInfo } from 'node:net'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import express from 'express'
import { MongoClient } from 'mongodb'

import { createAgentClient } from '../src/a2a.ts'
import { createService } from '../src/service.ts'
import type { Hosts } from '../src/web.ts'
import { API_KEY, startFakeLibreChat } from './fake-librechat.ts'

const WORLD = new URL('../../utopia-video-rental/tests/world.ts', import.meta.url)
export const hasWorld = existsSync(WORLD)
/** The real video store, Citizenship Office, registry and verifier. */
export const createWorld = async (): Promise<any> => (await import(WORLD.href)).createWorld()

export async function until<T>(what: string, look: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const found = await look()
    if (found) return found
  }
  throw new Error(`timed out: ${what}`)
}

export async function start({ hosts = {}, patience = 1000, requestsAtOnce = 50, requestsPerHour = 1000 }: { hosts?: Hosts; patience?: number; requestsAtOnce?: number; requestsPerHour?: number } = {}) {
  const mongo = await new MongoClient(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 }).connect()
  const db = mongo.db(`utopia_agent_test_${randomBytes(6).toString('hex')}`)
  const librechat = await startFakeLibreChat()
  const app = express()
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const url = `http://localhost:${(server.address() as AddressInfo).port}`
  const secrets = { walletKey: randomBytes(16).toString('hex'), agentSecret: 'agent secret', toolsToken: 'test-token' }
  const logged: string[] = []
  const service = await createService({
    ...secrets, app, db, hosts, patience, requestsAtOnce, requestsPerHour, publicUrl: url, name: 'Utopia Agent', pollMs: 50, answerTimeoutMs: 20_000, log: (line) => logged.push(line),
    agent: createAgentClient({ url: librechat.url, agentId: 'agent_1', apiKey: API_KEY }),
  })

  /** A browser on the page. */
  function browser() {
    let cookie = ''
    const call = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(url + path, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } })
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return { status: response.status, body: await response.json() }
    }
    return { me: async () => (await call('/api/me')).body, connect: (headers: Record<string, string> = { origin: url }) => call('/api/connect', { method: 'POST', headers }) }
  }
  /** A tool call as LibreChat makes it. */
  async function tool(conversation: string, name: string, args: Record<string, unknown>, token = secrets.toolsToken): Promise<string> {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, 'x-conversation-id': conversation } } }) as never)
    try {
      return ((await client.callTool({ name, arguments: args })) as any).content[0].text
    } finally {
      await client.close()
    }
  }
  return {
    url, service, librechat, browser, tool, logged, secrets,
    async close() {
      await service.stop()
      server.closeAllConnections()
      server.close()
      await librechat.stop()
      await db.dropDatabase()
      await mongo.close()
    },
  }
}
