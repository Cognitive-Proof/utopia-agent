// What is kept. What a person lets their agent do is decided in their wallet, and kept here as the wallet said it last.
import type { Collection, Db } from 'mongodb'

export type State =
  /** Given an invitation. */
  | 'invited'
  /** A wallet took it, and is asking its person. */
  | 'asking'
  | 'allowed'
  | 'declined'
  /** It was allowed, and isn't any more. */
  | 'ended'

/** Somebody who connected a wallet, or is about to. Connecting again makes another one, with another key. */
export type Person = {
  _id: string
  /** Credo's id of their invitation, and its link. */
  invitationId: string
  invitationUrl?: string
  /** The hash of the cookie of the browser that got the invitation. */
  session: string
  state: State
  connectionId?: string
  /** The sites that their agent may deal with. */
  sites: string[]
  createdAt: Date
}

export type Chat = {
  /** The person. */
  _id: string
  /** The conversation in LibreChat. */
  contextId?: string
  /** A task that waits for the person's answer. */
  taskId?: string
}

export type ChatMessage = {
  /** Made from the person and the message's own id, so that one sent twice counts once. */
  _id: string
  person: string
  receivedAt: Date
  state: 'queued' | 'answered' | 'done'
  /** Whether it counts towards what one person can ask in an hour. */
  counts?: boolean
  text?: string
  threadId?: string
  /** Where it was sent in LibreChat, kept so that a repeat after a crash is the same call. */
  sentTo?: { contextId?: string; taskId?: string }
  /** The task it started or went on with, to follow after a restart. */
  startedTask?: string
  reply?: string
  doneAt?: Date
}

export type Activity = { person: string; at: Date; text: string }

export type Store = {
  people: Collection<Person>
  chats: Collection<Chat>
  messages: Collection<ChatMessage>
  /** Whose each conversation is. */
  conversations: Collection<{ _id: string; person: string }>
  activity: Collection<Activity>
  /** The messages of wallets that were acted on: one that comes again is not. */
  seen: Collection<{ _id: string; at: Date }>
}

const DAY = 86_400

export async function openStore(db: Db): Promise<Store> {
  const store: Store = {
    people: db.collection('agent_people'),
    chats: db.collection('agent_chats'),
    messages: db.collection('agent_messages'),
    conversations: db.collection('agent_conversations'),
    activity: db.collection('agent_activity'),
    seen: db.collection('agent_seen'),
  }
  await Promise.all([
    store.people.createIndex({ session: 1 }),
    store.people.createIndex({ invitationId: 1 }),
    store.people.createIndex({ connectionId: 1 }),
    store.messages.createIndex({ person: 1, state: 1, receivedAt: 1 }),
    // The text is gone by then. What is left only tells a message that arrives again from a new one.
    store.messages.createIndex({ doneAt: 1 }, { expireAfterSeconds: 7 * DAY }),
    store.activity.createIndex({ person: 1, at: -1 }),
    store.activity.createIndex({ at: 1 }, { expireAfterSeconds: 30 * DAY }),
    store.seen.createIndex({ at: 1 }, { expireAfterSeconds: 3 * DAY }),
  ])
  return store
}
