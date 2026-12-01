/**
 * Authentication for the remote web UI.
 *
 * Password + signed session cookie, as decided in Round 4. Remote access cannot be enabled
 * until a password is set — that check lives here rather than in the UI so it cannot be
 * bypassed by a config edit.
 *
 * The password hash, the session key and the saved tokens (API key, Hugging Face, FreeDNS) are
 * stored under DPAPI, so lifting %APPDATA% onto another machine yields nothing usable. The
 * Let's Encrypt account key and the certificate's private key under certs/ are NOT part of that:
 * they are plain files protected by Windows file permissions only (see selfhost.ts).
 * Passwords are scrypt-hashed; sessions are HMAC-signed with a per-install key.
 *
 * A secrets file that exists but cannot be read (locked by a scanner, DPAPI refusing, a damaged
 * file) is an error, never an empty file: every setter reads, changes one field and writes the
 * whole file back, so treating "could not read" as "nothing there" would erase the password, the
 * session key and every token on the next save. Getters degrade to "not set" so the app keeps
 * running; setters throw and leave the file as it was.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import { safeStorage } from 'electron'
import { APPDATA_DIR, SECRETS_FILE } from '../storage/paths'
import { logger } from '../log'
import { errorMessage } from '../../shared/format'

interface Secrets {
  passwordHash?: string
  passwordSalt?: string
  sessionKey?: string
  apiKey?: string
  hfToken?: string
  freednsToken?: string
}

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 }
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The saved secrets. A missing file (or an empty one, which holds nothing to lose) is `{}`; any
 * other failure throws, so a caller that goes on to write cannot overwrite what it failed to read.
 */
function readSecrets(): Secrets {
  let raw: Buffer
  try {
    raw = fs.readFileSync(SECRETS_FILE)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    return unreadable(err)
  }
  if (raw.length === 0) return {}
  try {
    // Encrypted at rest whenever the OS provides it.
    const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object')
    return parsed as Secrets
  } catch (err) {
    return unreadable(err)
  }
}

let lastUnreadableLog = 0

function unreadable(err: unknown): never {
  const reason = errorMessage(err)
  // Read on most requests; one line a minute is enough to show it in a diagnostics bundle.
  if (Date.now() - lastUnreadableLog > 60_000) {
    lastUnreadableLog = Date.now()
    logger.error('remote', 'the secrets file could not be read; saved logins are unavailable and nothing was overwritten', { file: SECRETS_FILE, reason })
  }
  throw new Error(`The saved secrets file could not be read (${reason}). Nothing was changed; restart the app, or restore secrets.json.bak if the file is damaged.`)
}

/** Runs a read-only lookup, answering `fallback` when the secrets file cannot be read. */
function readOnly<T>(fallback: T, fn: (s: Secrets) => T): T {
  try {
    return fn(readSecrets())
  } catch {
    return fallback
  }
}

/**
 * Writes the whole file or none of it: to a temp file first, then renamed over the real one, with
 * the previous file kept as `.bak`. A crash or a full disk mid-write leaves the old file intact.
 */
function writeSecrets(secrets: Secrets): void {
  fs.mkdirSync(APPDATA_DIR, { recursive: true })
  const text = JSON.stringify(secrets)
  const payload = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(text)
    : Buffer.from(text, 'utf8')
  const tmp = `${SECRETS_FILE}.tmp`
  fs.writeFileSync(tmp, payload)
  try {
    // The setters read before they write, so a file that exists here was read successfully.
    if (fs.existsSync(SECRETS_FILE)) fs.copyFileSync(SECRETS_FILE, `${SECRETS_FILE}.bak`)
  } catch {
    /* a backup is a convenience; the rename below is what matters */
  }
  fs.renameSync(tmp, SECRETS_FILE)
  cachedSessionKey = secrets.sessionKey ?? null
}

function scrypt(password: string, salt: string): string {
  return crypto
    .scryptSync(password, salt, SCRYPT_PARAMS.keylen, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p })
    .toString('hex')
}

export function hasPassword(): boolean {
  return readOnly(false, (s) => !!(s.passwordHash && s.passwordSalt))
}

export function setPassword(password: string): void {
  if (password.length < 10) {
    throw new Error('Password must be at least 10 characters. This is reachable from the internet.')
  }
  const secrets = readSecrets()
  const salt = crypto.randomBytes(16).toString('hex')
  secrets.passwordSalt = salt
  secrets.passwordHash = scrypt(password, salt)
  // Rotating the session key logs out every existing browser.
  secrets.sessionKey = crypto.randomBytes(32).toString('hex')
  writeSecrets(secrets)
}

/**
 * Whether the password is the saved one. The hash runs on the thread pool: a sign-in attempt used
 * to block the main process (every window, every stream) for the length of an scrypt.
 */
export async function verifyPassword(password: string): Promise<boolean> {
  const s = readOnly<Secrets>({}, (x) => x)
  if (!s.passwordHash || !s.passwordSalt) return false
  const derived = await new Promise<Buffer>((resolve, reject) =>
    crypto.scrypt(password, s.passwordSalt as string, SCRYPT_PARAMS.keylen, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p }, (err, key) => (err ? reject(err) : resolve(key)))
  )
  const candidate = Buffer.from(derived.toString('hex'))
  const stored = Buffer.from(s.passwordHash)
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored)
}

/**
 * The HMAC key, kept in memory: every request verifies a cookie, and reading it from disk meant
 * a file read and a DPAPI decrypt each time. writeSecrets refreshes it, so a new password (which
 * rotates the key) takes effect at once.
 */
let cachedSessionKey: string | null = null

function sessionKey(): string {
  if (cachedSessionKey) return cachedSessionKey
  const secrets = readSecrets()
  if (!secrets.sessionKey) {
    secrets.sessionKey = crypto.randomBytes(32).toString('hex')
    writeSecrets(secrets)
  }
  cachedSessionKey = secrets.sessionKey
  return secrets.sessionKey
}

/**
 * Signs every browser out. Sessions are stateless HMAC tokens, so the only way to end one early
 * is to change the key they are signed with.
 */
export function revokeSessions(): void {
  const secrets = readSecrets()
  secrets.sessionKey = crypto.randomBytes(32).toString('hex')
  writeSecrets(secrets)
}

export function issueSession(): string {
  const expires = Date.now() + SESSION_TTL_MS
  const nonce = crypto.randomBytes(12).toString('hex')
  const payload = `${expires}.${nonce}`
  const sig = crypto.createHmac('sha256', sessionKey()).update(payload).digest('hex')
  return `${payload}.${sig}`
}

export function verifySession(token: string | undefined): boolean {
  if (!token) return false
  try {
    return verifyToken(token)
  } catch {
    // The key could not be read: nobody is signed in until it can be.
    return false
  }
}

function verifyToken(token: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [expires, nonce, sig] = parts
  if (Number(expires) < Date.now()) return false

  const expected = crypto.createHmac('sha256', sessionKey()).update(`${expires}.${nonce}`).digest('hex')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// ---------------------------------------------------------------- other secrets

export function getApiKey(): string | null {
  return readOnly(null, (s) => s.apiKey ?? null)
}

export function setApiKey(key: string | null): void {
  const s = readSecrets()
  if (key) s.apiKey = key
  else delete s.apiKey
  writeSecrets(s)
}

export function generateApiKey(): string {
  const key = `llmm-${crypto.randomBytes(24).toString('hex')}`
  setApiKey(key)
  return key
}

export function getHfToken(): string | null {
  return readOnly(null, (s) => s.hfToken ?? null)
}

export function setHfToken(token: string | null): void {
  const s = readSecrets()
  if (token) s.hfToken = token
  else delete s.hfToken
  writeSecrets(s)
}

export function getFreednsToken(): string | null {
  return readOnly(null, (s) => s.freednsToken ?? null)
}

export function setFreednsToken(token: string | null): void {
  const s = readSecrets()
  if (token) s.freednsToken = token
  else delete s.freednsToken
  writeSecrets(s)
}

// ---------------------------------------------------------------- brute-force defence

interface Attempt {
  count: number
  firstAt: number
  lockedUntil: number
}

const attempts = new Map<string, Attempt>()
const MAX_ATTEMPTS = 6
const WINDOW_MS = 15 * 60 * 1000
const LOCKOUT_MS = 15 * 60 * 1000

/** Drops every address whose failures have aged out of the window and whose lockout is over. */
function pruneAttempts(now: number): void {
  for (const [ip, a] of attempts) {
    if (a.lockedUntil <= now && now - a.firstAt > WINDOW_MS) attempts.delete(ip)
  }
}

/** How many addresses are being tracked; for the test that proves old ones are dropped. */
export function trackedAttempts(): number {
  return attempts.size
}

/**
 * The key a client is locked out under.
 *
 * An IPv6 client is given a whole /64 and can use any address in it, so counting full addresses
 * would let it rotate to a fresh one on every guess and never lock out. IPv4-mapped IPv6
 * (`::ffff:1.2.3.4`) is the same client as its plain IPv4 form.
 */
export function normaliseClientKey(ip: string): string {
  const addr = ip.trim().toLowerCase().replace(/%.*$/, '')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr)
  if (mapped) return mapped[1]
  if (!addr.includes(':')) return addr
  // Expand "::" so the first four groups are the network part, whatever the notation.
  const [head, tail] = addr.split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = tail !== undefined && tail ? tail.split(':') : []
  const missing = Math.max(0, 8 - headGroups.length - tailGroups.length)
  const groups = addr.includes('::') ? [...headGroups, ...Array(missing).fill('0'), ...tailGroups] : headGroups
  if (groups.length !== 8) return addr
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64'
}

export function isLockedOut(ip: string): number {
  pruneAttempts(Date.now())
  const a = attempts.get(ip)
  if (!a) return 0
  if (a.lockedUntil > Date.now()) return Math.ceil((a.lockedUntil - Date.now()) / 1000)
  return 0
}

export function recordFailure(ip: string): void {
  const now = Date.now()
  pruneAttempts(now)
  const a = attempts.get(ip) ?? { count: 0, firstAt: now, lockedUntil: 0 }
  if (now - a.firstAt > WINDOW_MS) {
    a.count = 0
    a.firstAt = now
  }
  a.count++
  if (a.count >= MAX_ATTEMPTS) {
    a.lockedUntil = now + LOCKOUT_MS
    a.count = 0
    a.firstAt = now
  }
  attempts.set(ip, a)
}

export function recordSuccess(ip: string): void {
  attempts.delete(ip)
}
