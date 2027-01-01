// From environment variables (or .env) only. Without them: for this computer, with secrets made once and kept in data/.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Hosts } from './web.ts'

const ROOT = path.join(import.meta.dirname, '..')
try {
  process.loadEnvFile(path.join(ROOT, '.env'))
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}
const env = (key: string, fallback = '') => process.env[key]?.trim() || fallback
const DATA = path.resolve(env('DATA_DIR', path.join(ROOT, 'data')))

function secret(key: string, file: string) {
  if (env(key)) return env(key)
  const at = path.join(DATA, file)
  try {
    return readFileSync(at, 'utf8').trim()
  } catch {
    mkdirSync(DATA, { recursive: true, mode: 0o700 })
    const made = randomBytes(32).toString('hex')
    writeFileSync(at, made, { mode: 0o600, flag: 'wx' })
    return made
  }
}
/** films.utopia-world.dev=http://localhost:4113,… */
export function readHosts(text: string): Hosts {
  return Object.fromEntries(text.split(',').map((pair) => pair.trim()).filter(Boolean).map((pair) => {
    const [host, origin] = pair.split('=')
    if (!host || !origin) throw new Error('SITE_HOSTS is host=origin, separated by commas')
    return [host, new URL(origin).origin]
  }))
}

export function readConfig() {
  const port = Number(env('PORT', '4040'))
  const needed = (key: string) => {
    if (!env(key)) throw new Error(`${key} is not set: see README.md`)
    return env(key)
  }
  const count = (key: string, fallback: number) => {
    const value = Number(env(key, String(fallback)))
    if (!Number.isInteger(value) || value < 1) throw new Error(`${key} is a whole number, 1 or more`)
    return value
  }
  return {
    port,
    /** Only this computer, unless it is told otherwise. */
    host: env('HOST', '127.0.0.1'),
    /** Where people and their wallets reach it. Its DID is made from it, so changing it ends every connection. */
    publicUrl: env('PUBLIC_URL', `http://localhost:${port}`).replace(/\/+$/, ''),
    mongoUri: env('MONGODB_URI', 'mongodb://127.0.0.1:27017'),
    mongoDb: env('MONGODB_DB', 'utopia_agent'),
    name: env('AGENT_NAME', 'Utopia Agent'),
    librechat: { url: env('LIBRECHAT_URL', 'http://localhost:3080'), apiKey: needed('LIBRECHAT_API_KEY'), agentId: needed('LIBRECHAT_AGENT_ID') },
    hosts: readHosts(env('SITE_HOSTS')),
    answerTimeoutMs: Number(env('ANSWER_TIMEOUT_SECONDS', '900')) * 1000,
    /** For how many people the model works at the same time. LibreChat's own limit is 2 for one account, which all of them share. */
    requestsAtOnce: count('REQUESTS_AT_ONCE', 2),
    /** For one person. */
    requestsPerHour: count('REQUESTS_PER_HOUR', 20),
    /** Encrypts the DIDComm keys in the database. */
    walletKey: secret('WALLET_KEY', 'wallet-key'),
    /** The keys that sites know the agents by are made from it. */
    agentSecret: secret('AGENT_SECRET', 'agent-secret'),
    /** LibreChat shows it when it uses the tools. */
    toolsToken: secret('TOOLS_TOKEN', 'tools-token'),
  }
}
