import { z } from 'zod';

/** The part of A2A 1.0 (JSON-RPC) that Utopia Agent speaks with LibreChat. */

const partSchema = z.object({ text: z.string().optional(), data: z.unknown().optional() });
const partsSchema = z.array(partSchema).default([]);

const taskSchema = z.object({
  id: z.string().min(1),
  contextId: z.string().min(1),
  status: z.object({
    state: z.string(),
    message: z.object({ parts: partsSchema }).optional(),
  }),
  artifacts: z
    .array(z.object({ artifactId: z.string().default(''), parts: partsSchema }))
    .default([]),
});

export type Task = z.infer<typeof taskSchema>;

const rpcSchema = z.object({
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string().default(''),
      data: z
        .array(z.object({ reason: z.string().optional() }))
        .optional()
        .catch(undefined),
    })
    .optional(),
});

/** The task or context does not exist for this key, or takes no more messages. */
const TASK_NOT_FOUND = -32001;
const UNSUPPORTED_OPERATION = -32004;
const RETRYABLE = new Set([
  'UNAVAILABLE',
  'RATE_LIMIT_EXCEEDED',
  'CONCURRENT_RUNS_EXCEEDED',
  'MODERATION_UNAVAILABLE',
  'TOO_MANY_STREAMS',
]);

/** `retry`: may work later. `stale`: the chat cannot go on. `refused`: will not work as it is. */
export type FailureKind = 'retry' | 'stale' | 'refused';

function kindOf(code: number, reason?: string): FailureKind {
  if (reason && RETRYABLE.has(reason)) return 'retry';
  return code === TASK_NOT_FOUND || code === UNSUPPORTED_OPERATION ? 'stale' : 'refused';
}

export class A2AFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'A2AFailure';
  }
}

export interface OutgoingMessage {
  /** LibreChat starts one task for one id, so a repeated message starts no second one. */
  id: string;
  text: string;
  contextId?: string;
  taskId?: string;
}

export interface AgentClient {
  send(message: OutgoingMessage, signal?: AbortSignal): Promise<Task>;
  get(taskId: string, signal?: AbortSignal): Promise<Task>;
  cancel(taskId: string, signal?: AbortSignal): Promise<void>;
}

export interface AgentClientOptions {
  url: string;
  agentId: string;
  apiKey: string;
  timeoutMs?: number;
}

export function createAgentClient(options: AgentClientOptions): AgentClient {
  const { agentId, apiKey, timeoutMs = 30_000 } = options;
  const base = options.url.replace(/\/+$/, '');
  const url = `${base}/api/agents/a2a/v1/${encodeURIComponent(agentId)}`;

  async function call(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'A2A-Version': '1.0',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      body = await response.json().catch(() => undefined);
    } catch {
      signal?.throwIfAborted();
      throw new A2AFailure('retry', `${method}: LibreChat could not be reached`);
    }
    const parsed = rpcSchema.safeParse(body);
    const error = parsed.success ? parsed.data.error : undefined;
    if (error) {
      const reason = error.data?.find((detail) => detail.reason)?.reason;
      throw new A2AFailure(
        kindOf(error.code, reason),
        `${method}: ${error.message} (${reason ?? error.code})`,
        reason,
      );
    }
    if (!response.ok) {
      const retry = response.status === 429 || response.status >= 500;
      throw new A2AFailure(retry ? 'retry' : 'refused', `${method}: HTTP ${response.status}`);
    }
    if (!parsed.success || parsed.data.result === undefined)
      throw new A2AFailure('refused', `${method}: this is no A2A answer`);
    return parsed.data.result;
  }

  function readTask(value: unknown): Task {
    const task = taskSchema.safeParse(value);
    if (!task.success) throw new A2AFailure('refused', 'LibreChat sent no task');
    return task.data;
  }

  return {
    async send({ id, text, contextId, taskId }, signal) {
      const message = {
        messageId: id,
        role: 'ROLE_USER',
        parts: [{ text }],
        ...(contextId && { contextId }),
        ...(taskId && { taskId }),
      };
      const configuration = { returnImmediately: true, acceptedOutputModes: ['text/plain'] };
      const result = await call('SendMessage', { message, configuration }, signal);
      return readTask(z.object({ task: z.unknown() }).safeParse(result).data?.task);
    },
    get: async (id, signal) => readTask(await call('GetTask', { id }, signal)),
    cancel: async (id, signal) => void (await call('CancelTask', { id }, signal)),
  };
}

const textOf = (parts: { text?: string }[] = []): string =>
  parts
    .flatMap(({ text }) => text ?? [])
    .join('\n')
    .trim();

/** What a task says to the person in the chat, by what state it is in. */
export type Reading =
  | { kind: 'working' }
  /** It waits for LibreChat's account owner, whom the person in the chat need not be. */
  | { kind: 'owner' }
  | { kind: 'question' | 'answer' | 'failed'; text: string };

export function readOutcome({ status, artifacts }: Task): Reading {
  const said = textOf(status.message?.parts);
  switch (status.state) {
    case 'TASK_STATE_COMPLETED': {
      const answer = textOf(artifacts.find(({ artifactId }) => artifactId === 'answer')?.parts);
      const files = artifacts.some(({ artifactId }) => artifactId === 'files');
      const note = files ? '(The agent also made files, which cannot be sent here.)' : '';
      const text = [answer, said, note].filter(Boolean).join('\n\n');
      return { kind: 'answer', text: text || 'The agent gave no answer.' };
    }
    case 'TASK_STATE_INPUT_REQUIRED':
      return { kind: 'question', text: said || 'The agent needs more information.' };
    case 'TASK_STATE_AUTH_REQUIRED':
      return { kind: 'owner' };
    case 'TASK_STATE_FAILED':
    case 'TASK_STATE_REJECTED':
      return { kind: 'failed', text: said || 'The agent could not finish this.' };
    case 'TASK_STATE_CANCELED':
      return { kind: 'failed', text: 'This was stopped before it was finished.' };
    default:
      return { kind: 'working' };
  }
}
