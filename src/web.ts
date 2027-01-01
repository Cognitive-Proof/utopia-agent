// Requests to sites that a model names. So nothing here may reach this computer or its network, except the sites that whoever
// runs this maps to it (SITE_HOSTS).
import { lookup } from 'node:dns'
import { BlockList, type LookupFunction } from 'node:net'

import { Parser } from 'htmlparser2'
import { Agent as Dispatcher, fetch } from 'undici'

/** As the wallet has it, so that no site is asked about that it would refuse. */
export const SITE_NAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/

const MAX_BYTES = 512 * 1024
const MAX_URL = 2000
const TIMEOUT = 15_000

const closed = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) closed.addSubnet(net, bits, 'ipv4')
const open6 = new BlockList()
open6.addSubnet('2000::', 3, 'ipv6')
// Those that carry an IPv4 address or aren't for the internet
const closed6 = new BlockList()
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) closed6.addSubnet(net, bits, 'ipv6')
export const isPublicAddress = (address: string, family: number) =>
  family === 4 ? !closed.check(address, 'ipv4') : family === 6 && open6.check(address, 'ipv6') && !closed6.check(address, 'ipv6')

/** Checks the very addresses that are then connected to: a name can't change in between. */
const publicLookup: LookupFunction = (hostname, options, callback) =>
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, [])
    if (!addresses.length || !addresses.every(({ address, family }) => isPublicAddress(address, family))) {
      return callback(Object.assign(new Error('not a public address'), { code: 'EPRIVATE' }), [])
    }
    if (options.all) return callback(null, addresses)
    return callback(null, addresses[0]!.address, addresses[0]!.family)
  })
const toInternet = new Dispatcher({ connect: { lookup: publicLookup, timeout: TIMEOUT } })

export class UrlError extends Error {}
/** A model's idea of an address: https, a name and not a number, and the usual port. */
export function readUrl(text: string): URL {
  const given = text.trim()
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(given) ? given : `https://${given}`)
  } catch {
    throw new UrlError('That is not a web address.')
  }
  if (url.protocol === 'http:') url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !SITE_NAME.test(url.hostname) || /\.(local|localhost|internal|home\.arpa)$/.test(url.hostname)) {
    throw new UrlError('Only public https sites can be visited.')
  }
  if (url.href.length > MAX_URL) throw new UrlError('That address is too long.')
  url.hash = ''
  return url
}

export type Reply = { status: number; type: string; text: string; location?: string }

export type Hosts = Record<string, string>
/** Where a site really is: the same address, unless SITE_HOSTS puts it on this computer. */
export const targetOf = (url: URL, hosts: Hosts) => (Object.hasOwn(hosts, url.hostname) ? new URL(url.pathname + url.search, hosts[url.hostname]) : url)

export async function send(url: URL, { hosts, method = 'GET', headers = {}, body }: { hosts: Hosts; method?: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  const mapped = Object.hasOwn(hosts, url.hostname)
  const response = await fetch(targetOf(url, hosts), {
    method, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT),
    ...(mapped ? {} : { dispatcher: toInternet }),
    headers: { accept: 'text/markdown, text/plain, application/json, text/html;q=0.8', 'user-agent': 'utopia-agent', ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body }),
  })
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > MAX_BYTES) break // leaving the loop closes the connection
    chunks.push(chunk)
  }
  const location = response.headers.get('location')
  return {
    status: response.status, type: (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase(),
    text: Buffer.concat(chunks).toString('utf8'), ...(location ? { location } : {}),
  }
}

/** What a page says, with its links. A page that a script draws says little: such sites need an llms.txt. */
export function pageText(html: string, base: URL): string {
  const SILENT = new Set(['script', 'style', 'template', 'svg', 'noscript', 'head'])
  const BLOCK = new Set(['p', 'div', 'li', 'br', 'h1', 'h2', 'h3', 'h4', 'section', 'article', 'tr', 'main', 'header', 'footer', 'nav', 'ul', 'ol', 'table', 'pre'])
  let out = ''
  let silent = 0
  const links: string[] = []
  const parser = new Parser({
    onopentag(name, { href }) {
      if (SILENT.has(name)) silent++
      if (BLOCK.has(name)) out += '\n'
      if (name === 'a') links.push(href ?? '')
    },
    ontext: (text) => void (silent || (out += text)),
    onclosetag(name) {
      if (SILENT.has(name)) silent--
      if (BLOCK.has(name)) out += '\n'
      if (name !== 'a') return
      const href = links.pop()
      if (href && !silent && URL.canParse(href, base.href)) out += ` (${new URL(href, base).href})`
    },
  })
  parser.end(html)
  return out.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}
