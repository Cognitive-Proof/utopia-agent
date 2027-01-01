// https://utopia-world.dev/protocols/agent-approval/1.0: what an agent and a wallet say to each other about what the agent
// may do. Chat is ordinary Basic Message 2.0, on the same connection.
//
//   introduce         agent   { name, agent }      may it act for the person? `agent` is the did:key it signs in to sites with
//   introduce-answer  wallet  { allowed }          in the thread of the question
//   site              agent   { site }             may it sign in, and send things, there?
//   site-answer       wallet  { site, allowed }    in the thread of the question; or later, without one, to take it back
//   request           agent   { invitation }       a site's signed invitation. The site itself then asks the person
//   withdrawn         wallet  { site, action?, item? }  they took back what they agreed to there, and the site confirmed it
//   disconnect        wallet  {}                   the agent may not act for the person any more
import { type DidCommInboundMessageContext, DidCommMessage, DidCommMessageSender, DidCommOutboundMessageContext, IsValidMessageType, parseMessageType } from '@credo-ts/didcomm'
import { Expose } from 'class-transformer'

import type { createAgent } from '@cognitiveproof/didcomm-kit'

export const PROTOCOL = 'https://utopia-world.dev/protocols/agent-approval/1.0'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

type Credo = Awaited<ReturnType<typeof createAgent>>['credo']
type Options = { lastsMs: number; id?: string; thread?: string }

function messageClass(name: string, fields: string[]) {
  const type = parseMessageType(`${PROTOCOL}/${name}`)
  class Message extends DidCommMessage {
    static readonly type = type
    readonly type = type.messageTypeUri
    constructor(options?: Options & { body: Record<string, unknown> }) {
      super()
      if (!options) return
      this.id = options.id ?? this.generateId()
      this.setTiming({ outTime: new Date(), expiresTime: new Date(Date.now() + options.lastsMs) })
      if (options.thread) this.setThread({ threadId: options.thread })
      Object.assign(this, options.body)
    }
  }
  // What the decorators of a class would do
  IsValidMessageType(type)(Message.prototype, 'type')
  for (const field of fields) Expose({ name: field })(Message.prototype, field)
  return Message
}

const OURS = { introduce: messageClass('introduce', ['name', 'agent']), site: messageClass('site', ['site']), request: messageClass('request', ['invitation']) }
const WALLETS = {
  'introduce-answer': messageClass('introduce-answer', ['allowed']),
  'site-answer': messageClass('site-answer', ['site', 'allowed']),
  withdrawn: messageClass('withdrawn', ['site', 'action', 'item']),
  disconnect: messageClass('disconnect', []),
}

type Heard<Name> = { name: Name; id: string; thread: string; connectionId: string; body: Record<string, unknown> }
export type Said = { id: string; thread: string; connectionId: string; allowed: boolean; site?: string; action?: string; item?: string } & { name: keyof typeof WALLETS }

function listen<Name extends string>(credo: Credo, classes: Record<Name, ReturnType<typeof messageClass>>, take: (heard: Heard<Name>) => Promise<void>) {
  credo.didcomm.registerMessageHandlers((Object.keys(classes) as Name[]).map((name) => ({
    supportedMessages: [classes[name]],
    async handle(context: DidCommInboundMessageContext) {
      const connection = context.assertReadyConnection()
      const message = context.message as DidCommMessage
      const [sent, ends] = [message.timing?.outTime?.getTime() ?? 0, message.timing?.expiresTime?.getTime() ?? 0]
      if (sent > Date.now() + MINUTE || ends <= Date.now() || ends - sent > DAY) return undefined
      await take({ name, id: message.id, thread: message.threadId, connectionId: connection.id, body: { ...message } })
      return undefined
    },
  })))
}
async function send(credo: Credo, connectionId: string, Message: ReturnType<typeof messageClass>, body: Record<string, unknown>, options: Options) {
  const connection = await credo.didcomm.connections.getById(connectionId)
  const message = new Message({ body, ...options })
  await credo.context.dependencyManager.resolve(DidCommMessageSender).sendMessage(new DidCommOutboundMessageContext(message, { agentContext: credo.context, connection }))
}

/** Hears what wallets say. What is out of date is left out here; that it comes from the connection's wallet is up to DIDComm. */
export const hear = (credo: Credo, take: (said: Said) => Promise<void>) =>
  listen(credo, WALLETS, ({ body, ...rest }) => {
    const text = (name: 'site' | 'action' | 'item') => (typeof body[name] === 'string' ? { [name]: body[name] } : {})
    return take({ ...rest, allowed: body.allowed === true, ...text('site'), ...text('action'), ...text('item') })
  })
/** Sends a wallet one of ours. Throws when it could not be delivered. */
export const tell = (credo: Credo, connectionId: string, name: keyof typeof OURS, body: Record<string, unknown>, options: Options) => send(credo, connectionId, OURS[name], body, options)

// The wallet's side, for tests
export const hearAgent = (credo: Credo, take: (heard: Heard<keyof typeof OURS>) => Promise<void>) => listen(credo, OURS, take)
export const tellAgent = (credo: Credo, connectionId: string, name: keyof typeof WALLETS, body: Record<string, unknown>, options: Options) => send(credo, connectionId, WALLETS[name], body, options)
