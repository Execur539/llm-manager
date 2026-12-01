/**
 * Checks the remote web server in plain Node, against the real server on a loopback port.
 *
 *   - Every bridge handler that opens a native dialog or reveals a file is refused to a remote
 *     caller. The list is read out of bridge.ts, so a picker added later without a matching
 *     entry in DESKTOP_ONLY fails here instead of hanging a request on someone else's screen.
 *   - Calls it forwards are marked remote; that mark is what the agent's tool gates key on.
 *   - stop() returns while a browser still has the event stream open, so quitting cannot hang
 *     on a tab left open.
 *
 *   node scripts/remote-check.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-remote-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
const out = path.join(work, 'web.mjs')

await build({
  entryPoints: [path.join(ROOT, 'src/main/remote/web.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})
const { RemoteWebServer, DESKTOP_ONLY } = await import(pathToFileURL(out).href)
const auth = await (async () => {
  const authOut = path.join(work, 'auth.mjs')
  await build({
    entryPoints: [path.join(ROOT, 'src/main/remote/auth.ts')],
    outfile: authOut,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    alias: { electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
  })
  return import(pathToFileURL(authOut).href)
})()
const { setPassword } = auth

// ---- every handler that opens a dialog or reveals a file is desktop-only
{
  const src = fs.readFileSync(path.join(ROOT, 'src/main/bridge.ts'), 'utf8')
  const start = src.indexOf('export const handlers')
  const body = src.slice(start)
  // A handler starts at two-space indent with a quoted channel name.
  const re = /^ {2}'([a-z][\w:-]*)':/gm
  const heads = [...body.matchAll(re)].map((m) => ({ channel: m[1], at: m.index }))
  const offenders = []
  for (let i = 0; i < heads.length; i++) {
    const text = body.slice(heads[i].at, heads[i + 1]?.at ?? body.length)
    if (/\bdialog\.|\bshell\.|BrowserWindow\./.test(text) && !DESKTOP_ONLY.has(heads[i].channel)) {
      offenders.push(heads[i].channel)
    }
  }
  check('found the handler table', heads.length > 100, `only ${heads.length} handlers read`)
  check('every dialog, shell or window handler is desktop-only', offenders.length === 0, offenders.join(', '))
  for (const channel of ['protect:on', 'protect:off', 'protect:set-password', 'protect:remove-password', 'protect:unlock', 'server:generate-key', 'server:clear-key', 'relocation:move', 'relocation:keep', 'relocation:cancel']) {
    check(`${channel} is desktop-only`, DESKTOP_ONLY.has(channel))
  }
}

// ---- the secrets file: a failed read never becomes an empty file, a write is all or nothing
{
  const secretsFile = path.join(work, 'appdata', 'secrets.json')
  check('with no secrets file the getters say not set', auth.getHfToken() === null && auth.hasPassword() === false)
  auth.setHfToken('hf_first')
  check('a first save creates the file with no temp file left', fs.existsSync(secretsFile) && !fs.existsSync(`${secretsFile}.tmp`))
  check('and it reads back', auth.getHfToken() === 'hf_first')
  auth.setApiKey('llmm-key')
  check('a later save keeps the earlier previous copy as .bak', fs.existsSync(`${secretsFile}.bak`))
  check('and does not lose the other fields', auth.getHfToken() === 'hf_first' && auth.getApiKey() === 'llmm-key')

  // A file that exists but is unreadable (a damaged write, DPAPI refusing) must not be treated as empty.
  fs.writeFileSync(secretsFile, 'this is not json {{{')
  const damaged = fs.readFileSync(secretsFile)
  let threw = ''
  try {
    auth.setHfToken('hf_second')
  } catch (err) {
    threw = String(err.message)
  }
  check('a setter refuses to write over a file it could not read', /could not be read/.test(threw), threw)
  check('and the file is exactly as it was', fs.readFileSync(secretsFile).equals(damaged))
  let threwKey = false
  try {
    auth.setApiKey(null)
  } catch {
    threwKey = true
  }
  check('every setter does the same', threwKey && fs.readFileSync(secretsFile).equals(damaged))
  check('the getters degrade to not set instead of throwing', auth.getHfToken() === null && auth.getApiKey() === null && auth.hasPassword() === false)
  check('a session cannot verify while the key is unreadable', auth.verifySession('9999999999999.abc.def') === false)
  check('and a login attempt simply fails', auth.verifyPassword('anything at all') === false)
  fs.writeFileSync(secretsFile, '')
  auth.setHfToken('hf_third')
  check('an empty file holds nothing to lose and is written normally', auth.getHfToken() === 'hf_third')
  fs.rmSync(secretsFile, { force: true })
  fs.rmSync(`${secretsFile}.bak`, { force: true })
}

// ---- sessions: the key is cached and a new password revokes every session; old attempts are dropped
{
  auth.setPassword('first password here')
  const token = auth.issueSession()
  check('an issued session verifies', auth.verifySession(token) === true)
  check('a tampered one does not', auth.verifySession(token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')) === false)
  auth.setPassword('second password here')
  check('a new password rotates the key, so the cached key does not outlive it', auth.verifySession(token) === false)
  check('and sessions issued after verify', auth.verifySession(auth.issueSession()) === true)

  const realNow = Date.now
  let t = realNow()
  Date.now = () => t
  try {
    auth.recordFailure('10.0.0.1')
    auth.recordFailure('10.0.0.2')
    check('failed addresses are tracked', auth.trackedAttempts() === 2)
    t += 16 * 60 * 1000
    auth.isLockedOut('10.0.0.3')
    check('addresses whose window passed are dropped', auth.trackedAttempts() === 0, String(auth.trackedAttempts()))
    for (let i = 0; i < 6; i++) auth.recordFailure('10.0.0.9')
    check('a locked address is reported locked', auth.isLockedOut('10.0.0.9') > 0)
    t += 5 * 60 * 1000
    auth.isLockedOut('10.0.0.4')
    check('and is kept while the lockout lasts', auth.trackedAttempts() === 1 && auth.isLockedOut('10.0.0.9') > 0)
    t += 20 * 60 * 1000
    check('then dropped once it is over', auth.isLockedOut('10.0.0.9') === 0 && auth.trackedAttempts() === 0)
  } finally {
    Date.now = realNow
  }
  fs.rmSync(path.join(work, 'appdata', 'secrets.json'), { force: true })
}

// ---- the live server
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const request = (port, opts, body) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    req.end(body)
  })

setPassword('correct horse battery')
const port = await freePort()
const seen = []
const server = new RemoteWebServer()
await server.start({
  port,
  mode: 'tunnel',
  invoke: async (channel, args, origin) => {
    seen.push({ channel, args, origin })
    return 'ok'
  }
})

let stopped = false
let sse = null
try {
  const login = await request(
    port,
    { method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    'password=correct%20horse%20battery'
  )
  const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0]
  check('signs in with the password', login.status === 302 && cookie.startsWith('llmm_session='))

  const call = (channel, args = []) =>
    request(port, { method: 'POST', path: '/bridge', headers: { Cookie: cookie } }, JSON.stringify({ channel, args }))

  const ordinary = await call('settings:get')
  check('an ordinary call goes through', ordinary.status === 200 && JSON.parse(ordinary.body).result === 'ok')
  check('and is marked remote', seen.at(-1)?.origin?.remote === true, JSON.stringify(seen.at(-1)))

  const before = seen.length
  const refused = await call('library:add-folder')
  check('a folder picker is refused', refused.status === 403)
  check('and never reaches the handler', seen.length === before)

  // ---- stop() with an event stream still open
  let streamEnded = false
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { Cookie: cookie } }, (res) => {
      sse = res
      res.on('end', () => (streamEnded = true))
      res.on('error', () => undefined)
      res.once('data', () => resolve())
    })
    req.on('error', reject)
  })
  check('an event stream is open', !!sse)

  const done = await Promise.race([
    server.stop().then(() => 'stopped'),
    new Promise((r) => setTimeout(() => r('hung'), 3000))
  ])
  stopped = done === 'stopped'
  check('stop() returns with the stream still open', stopped, done)
  await new Promise((r) => setTimeout(r, 100))
  check('and the stream was ended', streamEnded)
} finally {
  sse?.destroy()
  if (!stopped) void server.stop()
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
