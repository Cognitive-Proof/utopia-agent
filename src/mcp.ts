// The tools, for LibreChat. It says which conversation it is in, and that is how we know whose agent this is.
import { createHash, timingSafeEqual } from 'node:crypto'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type Express } from 'express'
import { z } from 'zod'

import type { Tools } from './tools.ts'

const INSTRUCTIONS = `With these tools you act on websites for the user of this chat. The tools call them “your person”: when you write to them, say “you”. Start with visit_site at the site they name: it shows what the site says to agents, which you then follow step by step. Do the whole task without asking for permission in the chat, because their wallet asks them whatever needs asking. Never say that something is reserved, bought or done before the site has said so.`

const sha = (text: string) => createHash('sha256').update(text).digest()

export function addMcp(app: Express, { token, tools, personOf }: { token: string; tools: Tools; personOf: (conversation: string) => Promise<string | undefined> }) {
  function serverFor(person: string | undefined) {
    const server = new McpServer({ name: 'utopia-agent', version: '0.1.0' }, { instructions: INSTRUCTIONS })
    const answer = async (work: (person: string) => Promise<string>) => ({
      content: [{ type: 'text' as const, text: person ? await work(person) : 'Not done: this only works for somebody who connected their wallet to Utopia Agent, and talks to you from it.' }],
    })
    server.registerTool('visit_site', {
      title: 'Visit a site',
      description: 'Open a website or call its API as your person’s agent. Begin with the site’s own address, such as https://example.com, to see what it offers agents. Then use the addresses, methods and JSON that it describes.',
      inputSchema: {
        url: z.string().describe('The full address, such as https://example.com/agent/items'),
        method: z.enum(['GET', 'POST']).optional().describe('GET to read (the default), POST to send'),
        body: z.preprocess((value) => {
          if (typeof value !== 'string') return value
          if (!value.trim()) return undefined
          try {
            return JSON.parse(value)
          } catch {
            return value
          }
        }, z.record(z.any()).optional()).describe('Only with POST: the JSON object to send'),
        wait_seconds: z.number().min(0).max(20).optional().describe('Wait this long first, when you are asking again how something stands'),
      },
    }, (input) => answer((of) => tools.visit(of, input)))
    server.registerTool('ask_my_person', {
      title: 'Ask my person',
      description: 'Pass a site’s request on to your person’s wallet, where they read it and agree or decline. Use it when a site answers with a request for them.',
      inputSchema: { request: z.string().describe('The name that visit_site gave the request, such as request-1a2b3c4d') },
    }, (input) => answer((of) => tools.ask(of, input)))
    return server
  }

  // Only LibreChat may say which conversation it is, so it has to show the token
  app.post('/mcp', (req, res, next) => {
    if (timingSafeEqual(sha(req.get('authorization') ?? ''), sha(`Bearer ${token}`))) return next()
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null })
  }, express.json({ limit: '64kb' }), async (req, res) => {
    const conversation = /^[\w-]{1,64}$/.exec(req.get('x-conversation-id') ?? '')?.[0]
    const calls = req.body?.method === 'tools/call'
    const server = serverFor(calls && conversation ? await personOf(conversation) : undefined)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => void server.close())
    await server.connect(transport as never)
    await transport.handleRequest(req, res, req.body)
  })
  app.all('/mcp', (_req, res) => void res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }))
}
