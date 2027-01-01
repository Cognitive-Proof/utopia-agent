import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { start, until } from './setup.ts'
import { openWallet } from './wallet.ts'

const SHOP = 'https://shop.example.com'
let here: Awaited<ReturnType<typeof start>>
let requests: { method: string; url: string; signed: boolean; body: string }[] = []
const wallets: Awaited<ReturnType<typeof openWallet>>[] = []
const invitation = (issuer: string) => ({ type: ['VerifiableCredential', 'SignedInvitationCredential'], issuer, credentialSubject: { invitation: 'https://x.example', agent: 'x' }, proof: {} })
const site = createServer(async (req: IncomingMessage, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const signed = Boolean(req.headers.signature)
  requests.push({ method: req.method!, url: req.url!, signed, body })
  const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  if (req.url === '/away') return res.writeHead(302, { location: 'http://127.0.0.1/secret' }).end()
  if (req.url === '/moved') return res.writeHead(301, { location: '/private' }).end()
  if (req.url === '/offers') return json(200, [invitation('did:web:shop.example.com'), invitation('did:web:bank.example.com')])
  if (req.url!.startsWith('/private') && !signed) return json(401, {})
  if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Shop</h1>')
  if (req.url === '/llms.txt') return res.writeHead(404).end()
  return json(200, { ok: true })
})
before(async () => {
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  here = await start({ hosts: { 'shop.example.com': `http://127.0.0.1:${(site.address() as AddressInfo).port}` }, patience: 400 })
}, { timeout: 30_000 })
after(async () => {
  for (const wallet of wallets) await wallet.close()
  await here.close()
  site.closeAllConnections()
  site.close()
})

/** Somebody who opened the page, and connected a wallet. */
async function connected(at = here) {
  const tab = at.browser()
  assert.equal((await tab.connect()).status, 201)
  const wallet = await openWallet()
  wallets.push(wallet)
  await wallet.connect((await tab.me()).invitation)
  const { id, body } = await wallet.next('introduce')
  return { tab, wallet, question: id, introduced: body }
}
async function allowed() {
  const person = await connected()
  await person.wallet.tell('introduce-answer', { allowed: true }, person.question)
  await person.wallet.hears(/^Hello, I am Utopia Agent/)
  const word = `hi ${Math.random()}`
  await person.wallet.say(word)
  await person.wallet.hears(new RegExp(`You said: ${word}`))
  const at = here.librechat.received.findLast((m) => m.text === word)!
  const conversation = [...here.librechat.tasks.values()].find((t) => t.answer === `You said: ${at.text}`)!.contextId
  return { ...person, conversation, call: (name: string, args: Record<string, unknown>) => here.tool(conversation, name, args) }
}

test('the agent does nothing before the wallet says it may act', { timeout: 60_000 }, async () => {
  const { tab, wallet, question, introduced } = await connected()
  assert.equal(introduced.name, 'Utopia Agent')
  assert.match(String(introduced.agent), /^did:key:z6Mk/)
  const me = await until('the page', async () => ((m) => m.state === 'asking' && m)(await tab.me()))
  assert.equal(me.did, introduced.agent)
  assert.equal(me.invitation, undefined, 'the invitation is used up')
  await wallet.say('Buy everything')
  await wallet.hears(/Say yes there first/)
  assert.equal((await wallet.next('introduce')).id, question, 'the same question again, in case it got lost')
  // An answer about a site doesn't stand in for that
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: true })
  await wallet.tell('introduce-answer', { allowed: false }, question)
  await until('the no', async () => (await tab.me()).state === 'declined')
  await wallet.say('Hello?')
  await wallet.hears(/don’t act for you/)
  assert.ok(!here.librechat.received.some(({ text }) => /everything|Hello/.test(text)), 'the model saw none of it')
})

test('a site learns nothing, and is sent nothing, before the person allows it', { timeout: 60_000 }, async () => {
  const { tab, wallet, call } = await allowed()
  requests = []
  assert.match(await call('visit_site', { url: 'shop.example.com' }), /^Not done yet/, 'also only to read it')
  const buy = () => call('visit_site', { url: `${SHOP}/buy`, method: 'POST', body: '{"a":1}' })
  assert.match(await buy(), /^Not done yet/)
  assert.match(await buy(), /^Not done yet/)
  const first = await wallet.next('site')
  assert.equal(first.body.site, 'shop.example.com')
  assert.equal(wallet.asked.length, 0, 'asked once, not twice')
  assert.match(await call('visit_site', { url: `${SHOP}/find?q=carol` }), /^Not done yet/)
  assert.deepEqual(requests, [])
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: false }, first.id)
  await until('the no', async () => (await tab.me()).activity.some((a: any) => /don’t let/.test(a.text)))
  assert.match(await buy(), /said no/)
  assert.match(await call('visit_site', { url: 'shop.example.com' }), /said no/)
  assert.deepEqual(requests, [])

  // A yes, which comes again later, when it was taken back
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: true }, undefined, 'the-yes')
  await until('the yes', async () => (await tab.me()).sites.length)
  assert.match(await call('visit_site', { url: 'shop.example.com' }), /Shop/)
  assert.match(await buy(), /^HTTP 200/)
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/buy', signed: true, body: '{"a":1}' })
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: false })
  await until('taken back', async () => !(await tab.me()).sites.length)
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: true }, undefined, 'the-yes')
  await wallet.say('after the repeat')
  await wallet.hears(/after the repeat/)
  assert.deepEqual((await tab.me()).sites, [], 'a repeated message does nothing')
})

test('on one site only, and one person’s requests aren’t another’s', { timeout: 60_000 }, async () => {
  const [a, b] = await Promise.all([allowed(), allowed()])
  assert.notEqual(a.introduced.agent, b.introduced.agent)
  await a.wallet.tell('site-answer', { site: 'shop.example.com', allowed: true })
  await until('the yes', async () => (await a.tab.me()).sites.length)
  assert.deepEqual((await b.tab.me()).sites, [])
  assert.match(await a.call('visit_site', { url: `${SHOP}/moved` }), /^HTTP 200/)
  assert.match(await a.call('visit_site', { url: `${SHOP}/away` }), /sends you on to http:\/\/127\.0\.0\.1\/secret/)
  const offers = await a.call('visit_site', { url: `${SHOP}/offers` })
  assert.match(offers, /not this site’s own/)
  const request = /request-[0-9a-f]{8}/.exec(offers)![0]
  assert.match(await b.call('ask_my_person', { request }), /no such request/)
  assert.match(await a.call('ask_my_person', { request }), /^Sent/)
  assert.equal((await a.wallet.next('request')).body.invitation.issuer, 'did:web:shop.example.com')

  await a.wallet.tell('disconnect', {})
  await until('the end', async () => (await a.tab.me()).state === 'ended')
  assert.match(await a.call('visit_site', { url: `${SHOP}/private` }), /only works for somebody who connected/)
})

test('when the person takes their time, the agent goes on by itself', { timeout: 60_000 }, async () => {
  const { wallet, call } = await allowed()
  assert.match(await call('visit_site', { url: `${SHOP}/private` }), /^Not done yet/)
  await wallet.tell('site-answer', { site: 'shop.example.com', allowed: true }, (await wallet.next('site')).id)
  await wallet.hears(/You said: \(My wallet: I allowed you to deal with shop\.example\.com/)
  assert.match(await call('visit_site', { url: `${SHOP}/private` }), /^HTTP 200/)
})

test('a request is acknowledged at once, before its answer', { timeout: 60_000 }, async () => {
  const { wallet } = await allowed()
  const from = wallet.said.length
  await wallet.say('first thing')
  await wallet.say('second thing')
  await wallet.hears(/You said: second thing/)
  const heard = wallet.said.slice(from)
  assert.equal(heard[0], 'Processing your request…')
  assert.equal(heard.filter((t) => /^(Processing|Got it)/.test(t)).length, 2, 'one for each')
  assert.ok(heard.findIndex((t) => /^(Processing|Got it)/.test(t)) < heard.indexOf('You said: first thing'))
  // What is answered at once needs none, and neither does somebody it doesn't act for
  const then = wallet.said.length
  await wallet.say('/new')
  await wallet.hears(/^New conversation/)
  assert.equal(wallet.said.slice(then).filter((t) => /^(Processing|Got it)/.test(t)).length, 0)
  const other = await connected()
  await other.wallet.say('Buy everything')
  await other.wallet.hears(/Say yes there first/)
  assert.ok(!other.wallet.said.some((t) => /^(Processing|Got it)/.test(t)))
})

test('the chat says so when something is taken back', { timeout: 60_000 }, async () => {
  const { wallet } = await allowed()
  await wallet.tell('withdrawn', { site: 'shop.example.com', action: 'reserve', item: 'A Hat' })
  await wallet.hears(/^Your reservation of “A Hat” at shop\.example\.com has been revoked\.$/)
  await wallet.tell('withdrawn', { site: 'shop.example.com' })
  await wallet.hears(/^What you agreed to with shop\.example\.com has been revoked\.$/)
  const other = await connected()
  await other.wallet.tell('withdrawn', { site: 'shop.example.com' })
  await other.wallet.say('Hello?')
  await other.wallet.hears(/Say yes there first/)
  assert.ok(!other.wallet.said.some((t) => /revoked/.test(t)), 'not for an agent that may not act for them')
})

test('so many people at once, and so much an hour from each', { timeout: 60_000 }, async () => {
  const small = await start({ requestsAtOnce: 1, requestsPerHour: 2, patience: 400 })
  try {
    const join = async () => {
      const person = await connected(small)
      await person.wallet.tell('introduce-answer', { allowed: true }, person.question)
      await person.wallet.hears(/^Hello, I am/)
      return person.wallet
    }
    const [a, b] = [await join(), await join()]
    small.librechat.respond(({ text }) => (text === 'slow' ? { state: 'TASK_STATE_WORKING' } : { answer: `You said: ${text}` }))
    await a.say('slow')
    await a.hears(/^Processing/)
    await b.say('me too')
    await b.hears(/^I’m busy with other people/)
    // Their own next one waits for the first, as ever
    await a.say('and this')
    await a.hears(/^Got it/)
    const slow = await until('the slow one', () => [...small.librechat.tasks.values()].find((t) => t.state === 'TASK_STATE_WORKING'))
    Object.assign(slow, { state: 'TASK_STATE_COMPLETED', answer: 'Done at last' })
    await a.hears(/You said: and this/)
    // Now there is room again, and what was turned away didn't count
    await sleep(200)
    await b.say('now me')
    await b.hears(/You said: now me/)
    await a.say('a third')
    await a.hears(/^That’s as much as I can do/)
    await a.say('/new')
    await a.hears(/^New conversation/)
    await sleep(200)
    await b.say('again')
    await b.hears(/You said: again/)
    assert.deepEqual(small.librechat.received.map(({ text }) => text), ['slow', 'and this', 'now me', 'again'])
    // To go on after a late yes is not another request
    const conversation = small.librechat.tasks.get('t3')!.contextId
    assert.match(await small.tool(conversation, 'visit_site', { url: `${SHOP}/private` }), /^Not done yet/)
    await b.tell('site-answer', { site: 'shop.example.com', allowed: true }, (await b.next('site')).id)
    await b.hears(/You said: \(My wallet: I allowed you/)
  } finally {
    await small.close()
  }
})

test('who may ask what', { timeout: 30_000 }, async () => {
  const tab = here.browser()
  assert.equal((await tab.connect({})).status, 403)
  assert.equal((await tab.connect({ origin: 'https://evil.example' })).status, 403)
  assert.deepEqual(await tab.me(), { name: 'Utopia Agent', state: 'new' })
  assert.equal((await tab.connect()).status, 201)
  const { invitation: link } = await tab.me()
  await tab.connect()
  assert.equal((await tab.me()).invitation, link, 'the same one again')
  await assert.rejects(here.tool('c1', 'visit_site', { url: SHOP }, 'wrong'))
  assert.match(await here.tool('{{LIBRECHAT_BODY_CONVERSATIONID}}', 'visit_site', { url: `${SHOP}/private` }), /only works for somebody who connected/)
})
