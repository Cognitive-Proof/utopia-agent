import express from 'express';
import type { AddressInfo } from 'node:net';

interface FakeTask {
  id: string;
  contextId: string;
  state: string;
  said?: string;
  answer?: string;
}

interface Received {
  id: string;
  text: string;
  contextId?: string;
  taskId?: string;
}

export const API_KEY = 'sk-test';

/** Answers as `packages/api/src/agents/a2a/server` does, as far as Utopia Agent can tell. */
export async function startFakeLibreChat() {
  const received: Received[] = [];
  const tasks = new Map<string, FakeTask>();
  const byMessage = new Map<string, FakeTask>();
  const contexts = new Set<string>();
  const canceled: string[] = [];
  const failures: ('unavailable' | 'down')[] = [];
  let respond = (message: Received): Partial<FakeTask> => ({ answer: `You said: ${message.text}` });
  let count = 0;

  const view = ({ id, contextId, state, said, answer }: FakeTask) => ({
    id,
    contextId,
    status: { state, ...(said && { message: { parts: [{ text: said }] } }) },
    artifacts: answer ? [{ artifactId: 'answer', parts: [{ text: answer }] }] : [],
  });

  const app = express().use(express.json());
  app.post('/api/agents/a2a/v1/:agentId', (req, res) => {
    if (req.get('authorization') !== `Bearer ${API_KEY}`)
      return void res.status(401).json({ error: { message: 'Unauthorized.' } });
    const failure = failures.shift();
    if (failure === 'down') return void res.status(502).send('Bad gateway');
    const { method, params } = req.body;
    const fail = (code: number, message: string, reason?: string) =>
      void res.json({
        jsonrpc: '2.0',
        id: 1,
        error: { code, message, ...(reason && { data: [{ reason }] }) },
      });
    const ok = (result: unknown) => void res.json({ jsonrpc: '2.0', id: 1, result });
    if (failure) return fail(-32000, 'The service is unavailable.', 'UNAVAILABLE');
    if (method === 'SendMessage') {
      const { messageId: id, parts, contextId, taskId } = params.message;
      const known = byMessage.get(id);
      if (known) return ok({ task: view(known) });
      const message = { id, text: parts[0].text, contextId, taskId };
      if (contextId && !contexts.has(contextId)) return fail(-32001, 'Task or context not found.');
      const waiting = taskId ? tasks.get(taskId) : undefined;
      if (taskId && waiting?.state !== 'TASK_STATE_INPUT_REQUIRED')
        return fail(-32004, 'The task has ended.');
      received.push(message);
      const task = waiting ?? { id: `t${++count}`, contextId: contextId ?? `c${count}`, state: '' };
      Object.assign(task, { said: undefined, state: 'TASK_STATE_COMPLETED' }, respond(message));
      contexts.add(task.contextId);
      tasks.set(task.id, task);
      byMessage.set(id, task);
      return ok({ task: view(task) });
    }
    const task = tasks.get(params.id);
    if (!task) return fail(-32001, 'Task or context not found.');
    if (method === 'CancelTask') {
      canceled.push(task.id);
      task.state = 'TASK_STATE_CANCELED';
    }
    return ok(view(task));
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    tasks,
    contexts,
    canceled,
    failures,
    respond: (next: typeof respond) => (respond = next),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}
