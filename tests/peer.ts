// Utopia Agent and the real video store, for the tests of a wallet in another language (Open Wallet:
// crates/owt-holder/tests/utopia_agent.rs). Driven over a JSON API; prints a line of JSON when ready; ends with its stdin.
import express from 'express'
import type { AddressInfo } from 'node:net'

import { keyFor, signedHeaders } from '../src/keys.ts'
import { createWorld, start } from './setup.ts'

const SITE = 'films.utopia-world.dev'
const world = await createWorld()
const here = await start({ hosts: { [SITE]: world.url }, patience: 15_000 })
const { people, conversations } = here.service.store
const tab = here.browser()

/** A signed invitation of the store, as the agent of `person` would get it. */
async function invitation(person: string, film: string) {
  const url = new URL('/agent/reservations', world.url)
  const body = JSON.stringify({ film })
  const response = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signedHeaders(keyFor(here.secrets.agentSecret, person), 'POST', url, body) } })
  const made = await response.json()
  if (response.status !== 201) throw new Error(JSON.stringify(made))
  return made.invitation
}

const control = express().use(express.json({ limit: '1mb' }))
const route = (path: string, run: (body: any) => Promise<unknown>) =>
  control.post(path, (req, res) => void run(req.body).then((out) => res.json(out ?? {}), (error) => res.status(500).json({ error: String(error?.stack ?? error) })))
route('/connect', async () => {
  await tab.connect()
  return await tab.me()
})
route('/me', () => tab.me())
route('/tool', async ({ name, args }) => {
  const person = await people.findOne({ invitationUrl: { $exists: false } }, { sort: { createdAt: -1 } })
  const conversation = await conversations.findOne({ person: person!._id })
  return { text: await here.tool(conversation!._id, name, args) }
})
route('/card', async ({ birthDate }) => ({ url: await world.office.offerCard(birthDate) }))
/** What a dishonest agent passes on, or an honest one with a dishonest site. */
route('/pass-on', async ({ how, film }) => {
  const person = (await people.findOne({ state: 'allowed' }))!
  const made = await invitation(how === 'other-agent' ? 'somebody else' : person._id, film)
  if (how === 'altered') made.credentialSubject.invitation = (await invitation(person._id, film)).credentialSubject.invitation
  if (how === 'other-issuer') made.issuer = 'did:web:citizens.utopia-world.dev'
  await here.service.tell(person.connectionId!, 'request', { invitation: made })
})
route('/say', async ({ type, body }) => here.service.tell((await people.findOne({ state: 'allowed' }))!.connectionId!, type, body))

const server = control.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
let closing = false
const stop = async () => {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(1), 10_000).unref()
  await here.close()
  await world.close()
  process.exit(0)
}
process.stdin.on('end', stop).on('close', stop).resume()
console.log(JSON.stringify({ ready: true, control: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hosts: world.hosts, office: Boolean(world.office) }))
