// Utopia Agent: the page where people connect their wallet, the chat with it, and the tools that act on sites for them.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { createAgent } from '@cognitiveproof/didcomm-kit'
import {
  DidCommBasicMessageEventTypes, type DidCommBasicMessageRecord, DidCommBasicMessageRole, type DidCommBasicMessageV2StateChangedEvent,
  DidCommConnectionEventTypes, type DidCommConnectionStateChangedEvent,
} from '@credo-ts/didcomm'
import express, { type Express, type Request } from 'express'
import type { Db } from 'mongodb'
import QRCode from 'qrcode'

import type { AgentClient } from './a2a.ts'
import { createChats } from './chat.ts'
import { keyFor } from './keys.ts'
import { addMcp } from './mcp.ts'
import { hear, type Said, tell } from './protocol.ts'
import { openStore, type Person } from './store.ts'
import { createTools } from './tools.ts'
import type { Hosts } from './web.ts'

const HOUR = 3_600_000
const INVITATION_HOURS = 24
const MAX_INVITED = 500
const COOKIE = 'utopia_agent'
/** The wallet opens an agent's invitation by this goal code. */
const GOAL = 'utopia.agent'

export type ServiceOptions = {
  /** Must have no body parser before the service is added to it. */
  app: Express
  db: Db
  publicUrl: string
  name: string
  walletKey: string
  agentSecret: string
  toolsToken: string
  hosts: Hosts
  agent: AgentClient
  answerTimeoutMs: number
  requestsAtOnce: number
  requestsPerHour: number
  patience?: number
  pollMs?: number
  log?: (line: string) => void
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type Service = Awaited<ReturnType<typeof createService>>
export async function createService(options: ServiceOptions) {
  const { app, db, name, publicUrl, log = console.error } = options
  const store = await openStore(db)
  const { people, activity } = store
  const kit = await createAgent({ app, db, label: name, publicUrl, walletKey: options.walletKey, contexts: {} })
  const { didcomm, events } = kit.credo
  const note = async (person: string, text: string) => void (await activity.insertOne({ person, at: new Date(), text }))

  async function say(person: string, text: string, threadId?: string) {
    const connectionId = (await people.findOne({ _id: person }))?.connectionId
    if (!connectionId) throw new Error('no wallet')
    const sent = await didcomm.basicMessages.sendMessage(connectionId, text, threadId)
    await didcomm.basicMessages.deleteById(sent.id)
  }

  // ---- The chat ----

  const chats = createChats({
    store, agent: options.agent, send: say, answerTimeoutMs: options.answerTimeoutMs, maxQueued: 20, maxMessageChars: 32_000, log,
    maxAtOnce: options.requestsAtOnce, maxPerHour: options.requestsPerHour,
    ...(options.pollMs ? { pollMs: options.pollMs } : {}),
    onConversation: async (person, contextId) => void (await store.conversations.updateOne({ _id: contextId }, { $setOnInsert: { person } }, { upsert: true })),
    async refusal(person) {
      const state = (await people.findOne({ _id: person }))?.state
      if (state === 'asking') return 'Your wallet asks you whether I may act for you, under Requests. Say yes there first.'
      if (state !== 'allowed') return `I don’t act for you any more. To connect again, go to ${publicUrl}`
    },
  })

  // ---- The tools ----

  const tools = createTools({
    secret: options.agentSecret, hosts: options.hosts, log: note,
    ...(options.patience ? { patience: options.patience } : {}),
    allows: async (person, site) => Boolean(await people.findOne({ _id: person, state: 'allowed', sites: site })),
    async tell(person, type, body, how) {
      const found = await people.findOne({ _id: person, state: 'allowed' })
      if (!found?.connectionId) throw new Error('no wallet')
      await tell(kit.credo, found.connectionId, type, body, how)
    },
    // The model stopped, because the person took their time: it goes on now
    onLateYes: (person, site) =>
      chats.receive({ person, id: randomUUID(), text: `(My wallet: I allowed you to deal with ${site}. Go on with what I asked you.)`, receivedAt: new Date(), goesOn: true }),
  })
  addMcp(app, {
    token: options.toolsToken, tools,
    async personOf(conversation) {
      // The model can be faster than the answer that tells us which conversation it is in
      for (let i = 0; i < 30; i++) {
        const found = await store.conversations.findOne({ _id: conversation })
        if (found) return (await people.findOne({ _id: found.person, state: 'allowed' }))?._id
        await sleep(100)
      }
    },
  })

  // ---- What wallets do ----

  /** Asks a wallet whether the agent may act. Always with the same id, so a wallet that has the question already ignores it. */
  async function introduce({ _id, connectionId }: Person) {
    const how = { lastsMs: INVITATION_HOURS * HOUR, id: sha(`introduce ${_id} ${connectionId}`) }
    await tell(kit.credo, connectionId!, 'introduce', { name, agent: keyFor(options.agentSecret, _id).id }, how)
  }
  /** Until it is delivered: without this question, a wallet has nothing to say yes to. */
  async function introduceSurely(person: Person) {
    for (const wait of [1_000, 5_000, 20_000, 0]) {
      const late = new AbortController()
      try {
        return await Promise.race([introduce(person), sleep(5_000, undefined, { signal: late.signal }).then(() => { throw new Error('no answer from the wallet') })])
      } catch (error) {
        log(`could not introduce the agent: ${reason(error)}`)
      } finally {
        late.abort()
      }
      await sleep(wait, undefined, { ref: false })
      if (!(await people.findOne({ _id: person._id, state: 'asking' }))) return
    }
  }
  const onConnection = ({ payload }: DidCommConnectionStateChangedEvent) => {
    const { id: connectionId, outOfBandId, isReady } = payload.connectionRecord
    if (!outOfBandId || !isReady) return
    // Anyone who knows our DID can connect. Only a wallet with an invitation is somebody's
    people.findOneAndUpdate(
      { invitationId: outOfBandId, state: 'invited', createdAt: { $gt: new Date(Date.now() - INVITATION_HOURS * HOUR) } },
      { $set: { state: 'asking', connectionId }, $unset: { invitationUrl: '' } }, { returnDocument: 'after' },
    ).then((person) => person && introduceSurely(person)).catch((error) => log(`could not introduce the agent: ${reason(error)}`))
  }

  async function heard({ name: type, id, connectionId, allowed, site, action, item }: Said) {
    const person = await people.findOne({ connectionId, state: { $in: ['asking', 'allowed'] } })
    if (!person) return
    const { _id } = person
    const fresh = await store.seen.insertOne({ _id: sha(JSON.stringify([connectionId, id])), at: new Date() }).then(() => true, (error) => {
      if (error?.code === 11000) return false
      throw error
    })
    if (!fresh) return
    if (type === 'introduce-answer' && person.state === 'asking') {
      await people.updateOne({ _id }, { $set: { state: allowed ? 'allowed' : 'declined' } })
      if (!allowed) return
      await note(_id, 'You let this agent act for you')
      await say(_id, `Hello, I am ${name}. Ask me to do something on a website, for example: Go to films.utopia-world.dev and reserve Two Left Skis for me.\n\nBefore I deal with a site for the first time, your wallet asks you. And when a site wants you to agree to something, it asks you there too. To start over, write /new.`)
    } else if (type === 'site-answer' && person.state === 'allowed' && site) {
      await people.updateOne({ _id, state: 'allowed' }, allowed ? { $addToSet: { sites: site } } : { $pull: { sites: site } })
      await note(_id, allowed ? `You let it deal with ${site}` : `You don’t let it deal with ${site}`)
      await tools.answered(_id, site, allowed)
    } else if (type === 'withdrawn' && person.state === 'allowed' && site) {
      const what = item ? ` of “${item.replace(/\p{Cc}/gu, ' ').slice(0, 100)}”` : ''
      await note(_id, `You took back what you agreed to with ${site}`)
      await say(_id, action === 'reserve' ? `Your reservation${what} at ${site} has been revoked.` : `What you agreed to with ${site} has been revoked.`)
    } else if (type === 'disconnect') {
      await people.updateOne({ _id }, { $set: { state: 'ended', sites: [] } })
      await note(_id, 'You disconnected this agent')
      tools.forget(_id)
    }
  }

  let lastTime = 0
  /** Credo has the message in the database until it is kept here, so a crash loses none. */
  async function take({ id, connectionId, content, threadId, createdAt }: DidCommBasicMessageRecord) {
    const person = await people.findOne({ connectionId })
    if (person) {
      // They can't say yes to a question that got lost
      if (person.state === 'asking') introduce(person).catch((error) => log(`could not introduce the agent: ${reason(error)}`))
      // No two alike, since this is what keeps the messages in order
      lastTime = Math.max(createdAt.getTime(), lastTime + 1)
      await chats.receive({ person: person._id, id: threadId ?? id, text: content, receivedAt: new Date(lastTime) })
    }
    await didcomm.basicMessages.deleteById(id)
  }
  // One after the other, so that they are kept in the order they came
  let taking: Promise<unknown> = Promise.resolve()
  const enqueue = (record: DidCommBasicMessageRecord) => {
    taking = taking.then(() => take(record)).catch((error) => log(`a message was not taken: ${reason(error)}`))
  }
  const onMessage = ({ payload }: DidCommBasicMessageV2StateChangedEvent) => {
    if (payload.basicMessageRecord.role === DidCommBasicMessageRole.Receiver) enqueue(payload.basicMessageRecord)
  }

  hear(kit.credo, heard)
  events.on(DidCommConnectionEventTypes.DidCommConnectionStateChanged, onConnection)
  events.on(DidCommBasicMessageEventTypes.DidCommBasicMessageV2StateChanged, onMessage)
  const left: DidCommBasicMessageRecord[] = await didcomm.basicMessages.findAllByQuery({ role: DidCommBasicMessageRole.Receiver })
  left.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).forEach(enqueue)
  await chats.resume()

  // ---- The page ----

  const sessionOf = (req: Request) => {
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.get('cookie') ?? '')?.[1]
    return cookie ? sha(cookie) : undefined
  }
  const personHere = async (req: Request) => {
    const session = sessionOf(req)
    return session ? await people.findOne({ session }, { sort: { createdAt: -1 } }) : null
  }
  const isOpen = (person: Person) => person.state === 'invited' && person.invitationUrl && person.createdAt.getTime() > Date.now() - (INVITATION_HOURS / 2) * HOUR

  app.use((_req, res, next) => {
    res.set({
      'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    })
    next()
  })
  app.get('/health', async (_req, res) => {
    const ok = await db.command({ ping: 1 }).then(() => true, () => false)
    res.status(ok ? 200 : 503).json({ ok })
  })
  app.get('/api/me', async (req, res) => {
    const person = await personHere(req)
    res.set('cache-control', 'no-store')
    if (!person || (person.state === 'invited' && !isOpen(person))) return void res.json({ name, state: 'new' })
    const { _id, state, sites } = person
    const did = state === 'invited' ? undefined : keyFor(options.agentSecret, _id).id
    const done = await activity.find({ person: _id }, { sort: { at: -1 }, limit: 20, projection: { _id: 0, at: 1, text: 1 } }).toArray()
    const qr = person.invitationUrl ? await QRCode.toDataURL(person.invitationUrl, { errorCorrectionLevel: 'L', width: 640 }) : undefined
    res.json({ name, state, did, sites, activity: done, invitation: person.invitationUrl, qr })
  })
  app.post('/api/connect', async (req, res) => {
    // Not for other sites' pages
    if (req.get('origin') !== new URL(publicUrl).origin) return void res.status(403).json({ error: 'not from this page' })
    const here = await personHere(req)
    if (here && isOpen(here)) return void res.status(200).json({ state: 'invited' })
    const recent = { state: 'invited' as const, createdAt: { $gt: new Date(Date.now() - HOUR) } }
    if ((await people.countDocuments(recent)) >= MAX_INVITED) return void res.status(503).json({ error: 'Too many people are connecting. Try again later.' })
    const record = await didcomm.oob.createInvitation({ didCommVersion: 'v2', multiUseInvitation: false, label: name, goal: name, goalCode: GOAL })
    const message = record.outOfBandInvitation.v2Invitation ?? record.outOfBandInvitation
    const cookie = randomBytes(32).toString('base64url')
    await people.insertOne({
      _id: randomUUID(), invitationId: record.id, invitationUrl: message.toUrl({ domain: `${publicUrl}/` }), session: sha(cookie), state: 'invited', sites: [], createdAt: new Date(),
    })
    res.cookie(COOKIE, cookie, { httpOnly: true, sameSite: 'strict', secure: publicUrl.startsWith('https:'), maxAge: 365 * 24 * HOUR })
    res.status(201).json({ state: 'invited' })
  })
  app.use(express.static(path.join(import.meta.dirname, '../public')))

  return {
    did: kit.did,
    /** For tests: what a dishonest agent would send. */
    tell: (connectionId: string, type: 'introduce' | 'site' | 'request', body: Record<string, unknown>, lastsMs = HOUR) => tell(kit.credo, connectionId, type, body, { lastsMs }),
    store,
    async stop() {
      events.off(DidCommConnectionEventTypes.DidCommConnectionStateChanged, onConnection)
      events.off(DidCommBasicMessageEventTypes.DidCommBasicMessageV2StateChanged, onMessage)
      await taking
      await chats.stop()
      await kit.shutdown()
    },
  }
}
