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

// One bundle for every remote module, so the server, the auth state and the certificate manager
// are the same instances here as they are in the app.
const entry = path.join(work, 'entry.ts')
const fwd = (f) => path.join(ROOT, f).split(path.sep).join('/')
fs.writeFileSync(
  entry,
  [
    `export * from '${fwd('src/main/remote/web.ts')}'`,
    `export * as auth from '${fwd('src/main/remote/auth.ts')}'`,
    `export { certificates } from '${fwd('src/main/remote/selfhost.ts')}'`,
    `export * from '${fwd('src/main/remote/tunnel.ts')}'`,
    `export * from '${fwd('src/main/remote/lock.ts')}'`
  ].join(String.fromCharCode(10))
)

await build({
  entryPoints: [entry],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  // acme-client is CommonJS and calls require() on Node built-ins, which an ES bundle must be given.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})
const { RemoteWebServer, remoteWeb, DESKTOP_ONLY, auth, certificates, parseTunnelUrl, parseCookies, crossSiteRefusal, createLock, writeFileAtomic } =
  await import(pathToFileURL(out).href)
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
  for (const channel of ['protect:on', 'protect:off', 'protect:set-password', 'protect:remove-password', 'protect:unlock', 'server:generate-key', 'server:clear-key', 'relocation:move', 'relocation:keep', 'relocation:cancel', 'settings:set-hf-token', 'settings:set-freedns-token']) {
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
  check('and a login attempt simply fails', (await auth.verifyPassword('anything at all')) === false)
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
    const nk = auth.normaliseClientKey
    check('addresses in one IPv6 /64 share a lockout key',
      nk('2001:db8:1:2:aaaa:bbbb:cccc:dddd') === nk('2001:0db8:0001:0002::1') && nk('2001:db8:1:2::1') !== nk('2001:db8:1:3::1'))
    check('and IPv4, plain or mapped into IPv6, is one key', nk('::ffff:10.1.2.3') === '10.1.2.3' && nk('10.1.2.3') === '10.1.2.3')
    for (let i = 0; i < 6; i++) auth.recordFailure(nk(`2001:db8:5:6:${i}:${i}:${i}:${i}`))
    check('rotating addresses inside a /64 still locks the client out', auth.isLockedOut(nk('2001:db8:5:6::abcd')) > 0)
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

// ---- pure helpers
{
  const banner = [
    '2025-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
    '2025-01-01T00:00:01Z INF +--------------------------------------------------------------------------------------------+',
    '2025-01-01T00:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
    '2025-01-01T00:00:01Z INF |  https://quiet-river-mist-abc.trycloudflare.com                                            |'
  ].join('\n')
  check('a real banner yields its tunnel address', parseTunnelUrl(banner)?.url === 'https://quiet-river-mist-abc.trycloudflare.com')
  const failure =
    '2025-01-01T00:00:01Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host'
  const f = parseTunnelUrl(failure)
  check('a failed request is an error, not an address', !!f && 'error' in f && /failed to request quick Tunnel/.test(f.error), JSON.stringify(f))
  check('the API address is never taken for a tunnel', parseTunnelUrl('see https://api.trycloudflare.com/tunnel') === null)
  check('a mixed chunk takes the real address', parseTunnelUrl('https://api.trycloudflare.com/x ' + banner)?.url === 'https://quiet-river-mist-abc.trycloudflare.com')
  check('nothing yet is null', parseTunnelUrl('INF Starting tunnel') === null)

  check('a cookie with a stray percent sign does not throw', parseCookies('llmm_session=%; a=b%20c').llmm_session === '%')
  check('and well-formed ones still decode', parseCookies('a=b%20c').a === 'b c')

  const json = { 'content-type': 'application/json' }
  check('a JSON call with no origin headers is fine (curl, other clients)', crossSiteRefusal(json, 'tunnel', true) === null)
  check('JSON with a charset is fine', crossSiteRefusal({ 'content-type': 'application/json; charset=utf-8' }, 'tunnel', true) === null)
  check('text/plain is refused', crossSiteRefusal({ 'content-type': 'text/plain' }, 'tunnel', true) !== null)
  check('no content type is refused', crossSiteRefusal({}, 'tunnel', true) !== null)
  check('a cross-site fetch is refused', crossSiteRefusal({ ...json, 'sec-fetch-site': 'cross-site' }, 'tunnel', true) !== null)
  check('a same-origin fetch is fine', crossSiteRefusal({ ...json, 'sec-fetch-site': 'same-origin' }, 'tunnel', true) === null)
  check('an own-domain call from another origin is refused', crossSiteRefusal({ ...json, origin: 'https://evil.example', host: 'me.example.com' }, 'own-domain', true) !== null)
  check('an own-domain call from its own origin is fine', crossSiteRefusal({ ...json, origin: 'https://me.example.com', host: 'me.example.com' }, 'own-domain', true) === null)
  check('behind a tunnel the Host header proves nothing, so only the browser-set headers decide', crossSiteRefusal({ ...json, origin: 'https://x.trycloudflare.com', host: '127.0.0.1:9' }, 'tunnel', true) === null)

  const lock = createLock()
  const order = []
  const task = (name, ms, fail) => lock(async () => {
    order.push(`${name}:start`)
    await new Promise((r) => setTimeout(r, ms))
    order.push(`${name}:end`)
    if (fail) throw new Error(name)
    return name
  })
  const results = await Promise.allSettled([task('a', 40, true), task('b', 10), task('c', 0)])
  check('concurrent calls run one at a time, in order', order.join(',') === 'a:start,a:end,b:start,b:end,c:start,c:end', order.join(','))
  check('a failure goes to its own caller and does not stop the ones behind', results[0].status === 'rejected' && results[1].value === 'b' && results[2].value === 'c')

  const target = path.join(work, 'atomic.txt')
  await writeFileAtomic(target, 'one')
  await writeFileAtomic(target, 'two')
  check('an atomic write replaces the file whole and leaves no temp file', fs.readFileSync(target, 'utf8') === 'two' && !fs.existsSync(`${target}.tmp`))
  let failed = false
  try {
    await writeFileAtomic(path.join(work, 'no', 'such', 'dir', 'x'), 'x')
  } catch {
    failed = true
  }
  check('a write that cannot happen reports it', failed)

  let threw = false
  try {
    certificates.emit('renewal-error', 'boom')
  } catch {
    threw = true
  }
  check('a failed renewal with nobody listening does not throw', !threw)
}

// ---- a renewed certificate is served without a restart
{
  const forge = (await import('node-forge')).default
  const crypto = await import('node:crypto')
  const https = await import('node:https')
  const tlsDir = path.join(work, 'tls')
  fs.mkdirSync(tlsDir, { recursive: true })
  const certPath = path.join(tlsDir, 'site.crt')
  const keyPath = path.join(tlsDir, 'site.key')
  const issue = (cn) => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
    const key = forge.pki.privateKeyFromPem(pem)
    const cert = forge.pki.createCertificate()
    cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e)
    cert.serialNumber = '01'
    cert.validity.notBefore = new Date(Date.now() - 3600_000)
    cert.validity.notAfter = new Date(Date.now() + 86400_000)
    const attrs = [{ name: 'commonName', value: cn }]
    cert.setSubject(attrs)
    cert.setIssuer(attrs)
    cert.sign(key, forge.md.sha256.create())
    fs.writeFileSync(certPath, forge.pki.certificateToPem(cert))
    fs.writeFileSync(keyPath, pem)
  }
  const served = (p) =>
    new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: p, path: '/', rejectUnauthorized: false, agent: false }, (res) => {
        const cn = res.socket.getPeerCertificate().subject?.CN
        res.resume()
        res.on('end', () => resolve(cn))
      })
      req.on('error', reject)
      req.end()
    })
  issue('before.example')
  const tlsPort = await freePort()
  // The singleton: selfhost.ts reloads the one the app uses when a certificate is issued.
  const tlsServer = remoteWeb
  await tlsServer.start({ port: tlsPort, mode: 'tunnel', invoke: async () => 'ok', tls: { certPath, keyPath } })
  try {
    check('the server starts presenting the certificate on disk', (await served(tlsPort)) === 'before.example')
    issue('after.example')
    check('a renewed file alone changes nothing until it is announced', (await served(tlsPort)) === 'before.example')
    certificates.emit('issued', { certPath, keyPath })
    check('an issued certificate is served by the next connection', (await served(tlsPort)) === 'after.example')
    issue('other.example')
    certificates.emit('issued', { certPath: path.join(tlsDir, 'other.crt'), keyPath })
    check('a different domain\'s certificate does not reload this one', (await served(tlsPort)) === 'after.example')
    await tlsServer.stop()
    issue('stopped.example')
    certificates.emit('issued', { certPath, keyPath })
    let threw = false
    try {
      certificates.emit('issued', { certPath, keyPath, domain: 'x' })
    } catch {
      threw = true
    }
    check('an issued certificate with no server running is harmless', !threw)
  } finally {
    await tlsServer.stop()
  }
}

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
    request(
      port,
      { method: 'POST', path: '/bridge', headers: { Cookie: cookie, 'Content-Type': 'application/json' } },
      JSON.stringify({ channel, args })
    )
  check('the session cookie is Secure behind the tunnel too', /;\s*Secure/i.test(String(login.headers['set-cookie'])), String(login.headers['set-cookie']))
  check('and HttpOnly with SameSite=Strict', /HttpOnly/i.test(String(login.headers['set-cookie'])) && /SameSite=Strict/i.test(String(login.headers['set-cookie'])))
  check('a sign-in reply is not cacheable', login.headers['cache-control'] === 'no-store')
  const loginPage = await request(port, { method: 'GET', path: '/' })
  check('the login page carries a content security policy', /default-src 'self'/.test(String(loginPage.headers['content-security-policy'])) && /frame-ancestors 'none'/.test(String(loginPage.headers['content-security-policy'])))
  const badCookie = await request(port, { method: 'GET', path: '/', headers: { Cookie: 'llmm_session=%' } })
  check('a cookie that is not valid percent-encoding gets the login page, not a 500', badCookie.status === 200 && /Sign in/.test(badCookie.body), String(badCookie.status))

  const ordinary = await call('settings:get')
  check('an ordinary call goes through', ordinary.status === 200 && JSON.parse(ordinary.body).result === 'ok')
  check('and is marked remote', seen.at(-1)?.origin?.remote === true, JSON.stringify(seen.at(-1)))

  const before = seen.length
  const refused = await call('library:add-folder')
  check('a folder picker is refused', refused.status === 403)
  check('and never reaches the handler', seen.length === before)

  // ---- the bridge is for this app's own page, not for another site's
  {
    const n = seen.length
    const post = (headers, body = JSON.stringify({ channel: 'settings:get', args: [] })) =>
      request(port, { method: 'POST', path: '/bridge', headers: { Cookie: cookie, ...headers } }, body)
    const plain = await post({ 'Content-Type': 'text/plain' })
    check('a bridge call that is not declared JSON is refused', plain.status === 403)
    const none = await post({})
    check('and so is one with no content type', none.status === 403)
    const cross = await post({ 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' })
    check('a cross-site browser request is refused', cross.status === 403)
    check('none of them reached the handler', seen.length === n)
    const same = await post({ 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: 'https://abc.trycloudflare.com' })
    check('the page\'s own request goes through', same.status === 200)
    check('bridge replies are not cacheable', same.headers['cache-control'] === 'no-store')
    const hf = await call('settings:set-hf-token', ['hf_x'])
    const reach = await call('settings:patch', [{ remote: { enabled: true, mode: 'own-domain', domain: null } }])
    check('a remote session cannot change how the app is reached', reach.status === 403 && /remote\.(enabled|mode)/.test(reach.body), reach.body)
    const key = await call('settings:patch', [{ server: { enabled: true } }])
    check('nor turn the API server on through settings', key.status === 403)
    const unchanged = await call('settings:patch', [{ remote: { enabled: false, mode: 'tunnel', domain: null } }])
    check('a patch that carries the section unchanged still goes through', unchanged.status === 200, unchanged.body)
    check('saved tokens cannot be replaced from a remote session', hf.status === 403)
  }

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

  // ---- signing out ends every session
  {
    const get = await request(port, { method: 'GET', path: '/logout', headers: { Cookie: cookie } })
    check('a link or image cannot sign anyone out', get.status === 405)
    check('and the session still works afterwards', (await call('settings:get')).status === 200)
    const foreign = await request(port, { method: 'POST', path: '/logout', headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })
    check('a cross-site sign-out is refused', foreign.status === 403 && (await call('settings:get')).status === 200)
    const nobody = await request(port, { method: 'POST', path: '/logout' })
    check('signing out without a session changes nobody else\'s', nobody.status === 302 && (await call('settings:get')).status === 200)
    const out1 = await request(port, { method: 'POST', path: '/logout', headers: { Cookie: cookie } })
    check('a sign-out clears the cookie', out1.status === 302 && /Max-Age=0/.test(String(out1.headers['set-cookie'])))
    const after = await call('settings:get')
    check('and the token that was issued no longer works', after.status === 401, String(after.status))
    const again = await request(port, { method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 'password=correct%20horse%20battery')
    check('signing in again works', again.status === 302)

    // Wrong passwords from one address (behind a tunnel the address is Cloudflare's header), all at once.
    const guess = () =>
      request(port, { method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '9.9.9.9' } }, 'password=wrong%20wrong%20wrong')
    const burst = await Promise.all(Array.from({ length: 12 }, guess))
    check('a burst of simultaneous wrong guesses is cut off by the lockout', burst.filter((r) => r.status === 429).length > 0 || (await guess()).status === 429, burst.map((r) => r.status).join(','))
    const other = await request(port, { method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '8.8.8.8' } }, 'password=correct%20horse%20battery')
    check('and another address can still sign in', other.status === 302)
  }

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
