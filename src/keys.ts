// The key that sites know one person's agent by, and how it signs what it sends to them (RFC 9421, as Web Bot Auth has it).
import { createHash, createPrivateKey, createPublicKey, hkdfSync, type KeyObject, randomBytes, sign } from 'node:crypto'

import { TypedArrayEncoder } from '@credo-ts/core'

/** An Ed25519 private key in PKCS#8 is these bytes and 32 more. */
const PRIVATE_KEY = Buffer.from('302e020100300506032b657004220420', 'hex')

export type AgentKey = { id: string; privateKey: KeyObject }

/** Each person's agent has a key of its own, made from the secret each time. So sites can't take one for another. */
export function keyFor(secret: string, person: string): AgentKey {
  const seed = Buffer.from(hkdfSync('sha256', secret, 'utopia-agent', `agent:v1:${person}`, 32))
  const privateKey = createPrivateKey({ key: Buffer.concat([PRIVATE_KEY, seed]), format: 'der', type: 'pkcs8' })
  const raw = Buffer.from(createPublicKey(privateKey as never).export({ format: 'jwk' }).x!, 'base64url')
  return { id: `did:key:z${TypedArrayEncoder.toBase58(Buffer.concat([Buffer.from([0xed, 0x01]), raw]))}`, privateKey }
}

export function signedHeaders({ id, privateKey }: AgentKey, method: string, url: URL, body = ''): Record<string, string> {
  const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`
  const created = Math.floor(Date.now() / 1000)
  const params = `("@method" "@authority" "@path" "content-digest");created=${created};expires=${created + 60};nonce="${randomBytes(18).toString('base64')}";keyid="${id}";alg="ed25519";tag="web-bot-auth"`
  const base = [`"@method": ${method}`, `"@authority": ${url.host}`, `"@path": ${url.pathname}`, `"content-digest": ${digest}`, `"@signature-params": ${params}`].join('\n')
  return { 'content-digest': digest, 'signature-input': `sig1=${params}`, signature: `sig1=:${sign(null, Buffer.from(base), privateKey).toString('base64')}:` }
}
