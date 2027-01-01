import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentClient, Task } from './a2a.ts';
import type { ChatMessage, Store } from './store.ts';
import { A2AFailure, readOutcome } from './a2a.ts';

export interface IncomingMessage {
  person: string;
  /** The message's own id, which its sender chose. */
  id: string;
  text: string;
  receivedAt: Date;
}

export interface ChatOptions {
  store: Store;
  agent: AgentClient;
  /** Keeps whose conversation this is: the tools are told nothing but the conversation. */
  onConversation: (person: string, contextId: string) => Promise<void>;
  /** What to say instead of asking the agent, if this person's wallet doesn't let it act for them. */
  refusal: (person: string) => Promise<string | undefined>;
  /** Sends a DIDComm message. Throws when it could not be delivered. */
  send: (person: string, text: string, threadId?: string) => Promise<void>;
  answerTimeoutMs: number;
  maxQueued: number;
  maxMessageChars: number;
  pollMs?: number;
  /** Waits between attempts. Their number is how often something is tried again. */
  retryMs?: number[];
  log?: (message: string) => void;
}

export interface Chats {
  /** Keeps a message, and answers it in the background. Resolves once it is kept. */
  receive(message: IncomingMessage): Promise<void>;
  /** Goes on with what a restart has interrupted. */
  resume(): Promise<void>;
  /** Stops. What is not answered yet is kept for the next start. */
  stop(): Promise<void>;
}

const RETRY_MS = [1_000, 3_000, 10_000, 30_000, 60_000];

const TEXTS = {
  working: 'Processing your request…',
  later: 'Got it. I’ll do this as soon as I’m done with your last request.',
  fresh: 'New conversation. What would you like to talk about?',
  owner:
    'This needs the approval of the person who runs this agent. I will answer once it is given.',
  slow: 'This took too long, so I stopped. Please try again.',
  unavailable: 'The agent cannot be reached at the moment. Please try again later.',
  long: 'That message is too long for me.',
  busy: 'There are too many messages waiting. Please wait for an answer first.',
} as const;

const messageKey = ({ person, id }: IncomingMessage): string =>
  createHash('sha256')
    .update(JSON.stringify([person, id]))
    .digest('hex');

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Answers each person's messages in the order they came, one after the other. */
export function createChats(options: ChatOptions): Chats {
  const { store, agent, pollMs = 1_500, retryMs = RETRY_MS, log = console.error } = options;
  const stopping = new AbortController();
  const { signal } = stopping;
  const workers = new Map<string, Promise<void>>();
  const notices = new Set<Promise<void>>();

  /** Tries again what may work later. */
  async function persist<T>(work: () => Promise<T>, canRetry: (error: unknown) => boolean) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        signal.throwIfAborted();
        const wait = retryMs[attempt];
        if (wait === undefined || !canRetry(error)) throw error;
        await sleep(wait, undefined, { signal });
      }
    }
  }
  const isPassing = (error: unknown) => error instanceof A2AFailure && error.kind === 'retry';

  async function start(message: ChatMessage, text: string): Promise<Task> {
    const chat = await store.chats.findOne({ _id: message.person });
    let sentTo = message.sentTo ?? { contextId: chat?.contextId, taskId: chat?.taskId };
    for (;;) {
      await store.messages.updateOne({ _id: message._id }, { $set: { sentTo } });
      try {
        const target = sentTo;
        return await persist(
          () => agent.send({ id: message._id, text, ...target }, signal),
          isPassing,
        );
      } catch (error) {
        if (!(error instanceof A2AFailure) || error.kind !== 'stale') throw error;
        // The question ran out, or the chat was deleted in LibreChat: go on with what is left of it
        if (sentTo.taskId) sentTo = { contextId: sentTo.contextId };
        else if (sentTo.contextId) sentTo = {};
        else throw error;
      }
    }
  }

  async function ask(message: ChatMessage, text: string): Promise<string> {
    const { person } = message;
    const deadline = Date.now() + options.answerTimeoutMs;
    const { startedTask } = message;
    let task = await (startedTask
      ? persist(() => agent.get(startedTask, signal), isPassing)
      : start(message, text));
    await options.onConversation(person, task.contextId);
    await store.messages.updateOne({ _id: message._id }, { $set: { startedTask: task.id } });
    let told = false;
    for (;;) {
      const outcome = readOutcome(task);
      if (outcome.kind === 'question' || outcome.kind === 'answer' || outcome.kind === 'failed') {
        const { id, contextId } = task;
        const waiting = outcome.kind === 'question' ? { taskId: id } : {};
        await store.chats.replaceOne(
          { _id: person },
          { contextId, ...waiting },
          { upsert: true },
        );
        return outcome.text;
      }
      if (Date.now() >= deadline) {
        await agent
          .cancel(task.id, signal)
          .catch((error: unknown) => log(`chat: could not cancel a task: ${errorText(error)}`));
        return TEXTS.slow;
      }
      if (outcome.kind === 'owner' && !told) {
        told = true;
        await options
          .send(person, TEXTS.owner, message.threadId)
          .catch((error: unknown) => log(`chat: could not send a notice: ${errorText(error)}`));
      }
      await sleep(pollMs, undefined, { signal });
      const { id } = task;
      task = await persist(() => agent.get(id, signal), isPassing);
    }
  }

  async function answer(message: ChatMessage): Promise<string> {
    const text = (message.text ?? '').trim();
    if (text.toLowerCase() === '/new') {
      await store.chats.deleteOne({ _id: message.person });
      return TEXTS.fresh;
    }
    const refusal = await options.refusal(message.person);
    if (refusal) return refusal;
    try {
      return await ask(message, text);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof A2AFailure)) throw error;
      // The cause can name things of LibreChat that are not for the person in the chat
      log(`chat: no answer: ${error.message}`);
      return TEXTS.unavailable;
    }
  }

  async function handle(message: ChatMessage): Promise<void> {
    const { _id, person, threadId } = message;
    let { reply } = message;
    if (message.state === 'queued' || reply === undefined) {
      reply = await answer(message);
      await store.messages.updateOne({ _id }, { $set: { state: 'answered', reply } });
    }
    const text = reply;
    try {
      await persist(
        () => options.send(person, text, threadId),
        () => true,
      );
    } catch (error) {
      signal.throwIfAborted();
      log(`chat: an answer could not be delivered: ${errorText(error)}`);
    }
    await store.messages.updateOne(
      { _id },
      {
        $set: { state: 'done', doneAt: new Date() },
        $unset: { text: '', reply: '', sentTo: '', startedTask: '', threadId: '' },
      },
    );
  }

  const nextOf = (person: string) =>
    store.messages.findOne(
      { person, state: { $in: ['queued', 'answered'] } },
      { sort: { receivedAt: 1, _id: 1 } },
    );

  async function work(person: string): Promise<void> {
    for (let message = await nextOf(person); message; ) {
      await handle(message);
      message = await nextOf(person);
    }
  }

  function wake(person: string): void {
    if (signal.aborted || workers.has(person)) return;
    let failed = false;
    const worker = work(person)
      .catch((error: unknown) => {
        failed = true;
        if (!signal.aborted) log(`chat: stopped until the next message: ${errorText(error)}`);
      })
      .finally(async () => {
        workers.delete(person);
        // One that came in after the worker's last look
        if (!failed && !signal.aborted && (await nextOf(person).catch(() => null)))
          wake(person);
      });
    workers.set(person, worker);
  }

  /** Says at once that a message came: the answer can take minutes. */
  async function acknowledge(person: string, text: string, threadId: string): Promise<void> {
    try {
      if (!(await options.refusal(person))) await options.send(person, text, threadId);
    } catch (error) {
      log(`chat: could not send a notice: ${errorText(error)}`);
    }
  }

  return {
    async receive(incoming) {
      const { person, id, receivedAt } = incoming;
      const _id = messageKey(incoming);
      const base = { _id, person, receivedAt, threadId: id };
      const waiting = await store.messages.countDocuments({
        person,
        state: { $in: ['queued', 'answered'] },
      });
      const text = incoming.text.trim();
      // Far beyond the limit there is no answer either, or a flood would fill the database
      if (waiting >= options.maxQueued * 2) return;
      let message: ChatMessage = { ...base, state: 'queued', text };
      if (!text) return;
      if (waiting >= options.maxQueued) message = { ...base, state: 'answered', reply: TEXTS.busy };
      else if (text.length > options.maxMessageChars)
        message = { ...base, state: 'answered', reply: TEXTS.long };
      const { upsertedCount } = await store.messages.updateOne(
        { _id },
        { $setOnInsert: message },
        { upsert: true },
      );
      // Not for one that came twice, or that is answered at once anyway
      if (!upsertedCount || message.state !== 'queued' || text.toLowerCase() === '/new')
        return wake(person);
      const notice = acknowledge(person, waiting ? TEXTS.later : TEXTS.working, id).finally(() => {
        notices.delete(notice);
        wake(person);
      });
      notices.add(notice);
    },
    async resume() {
      const open = await store.messages.distinct('person', {
        state: { $in: ['queued', 'answered'] },
      });
      for (const person of open) wake(person);
    },
    async stop() {
      stopping.abort();
      await Promise.all(notices);
      await Promise.all(workers.values());
    },
  };
}
