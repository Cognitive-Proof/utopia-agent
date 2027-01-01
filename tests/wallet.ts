// A wallet for the tests, of Credo, that speaks the agent's protocol: what it is asked waits for the test to answer it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createWallet } from '@cognitiveproof/didcomm-test-wallet'

import { hearAgent, tellAgent } from '../src/protocol.ts'
import { until } from './setup.ts'

export async function openWallet() {
  const dir = mkdtempSync(path.join(tmpdir(), 'utopia-agent-wallet-'))
  const wallet = await createWallet({ dir })
  const asked: { name: string; id: string; body: Record<string, any> }[] = []
  const said: string[] = []
  hearAgent(wallet.credo as never, async (message) => void asked.push(message))
  wallet.credo.events.on('DidCommBasicMessageV2StateChanged' as never, (({ payload }: any) => {
    if (payload.basicMessageRecord.role === 'receiver') said.push(payload.basicMessageRecord.content)
  }) as never)
  let connectionId = ''
  return {
    asked, said,
    connect: async (url: string) => void ({ connectionId } = await wallet.connect(url)),
    say: (text: string) => wallet.credo.didcomm.basicMessages.sendMessage(connectionId, text),
    tell: (name: 'introduce-answer' | 'site-answer' | 'withdrawn' | 'disconnect', body: object, thread?: string, id?: string) =>
      tellAgent(wallet.credo as never, connectionId, name, body as Record<string, unknown>, { lastsMs: 60_000, ...(thread ? { thread } : {}), ...(id ? { id } : {}) }),
    /** The next thing it is asked. */
    next: (name: string) => until(name, () => {
      const at = asked.findIndex((m) => m.name === name)
      return at < 0 ? undefined : asked.splice(at, 1)[0]
    }),
    hears: (text: RegExp) => until(String(text), () => said.find((s) => text.test(s))),
    async close() {
      await wallet.shutdown()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
