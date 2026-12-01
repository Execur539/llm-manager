/**
 * The two HTTP servers' shutdown and body handling, run against the shipping modules.
 *
 * Three things here failed in ways nobody saw until the app was asked to quit:
 *
 *   - stop() waited on server.close(), which waits for every connection. A remote browser's
 *     event stream never ends on its own, so quitting the app, or turning remote access off,
 *     hung for as long as one tab stayed open.
 *   - Request bodies were joined with `data += chunk`. Each chunk was decoded separately, so a
 *     multi-byte character that straddled two chunks became two replacement characters, and the
 *     size limit counted characters instead of bytes.
 *   - ApiServer.stop() had the same close() wait for a request still being read or generated.
 *
 *   node scripts/net-check.mjs
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

// Everything the code under test writes goes to a throwaway directory.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-net-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')

const bundle = async (name, contents) => {
  const out = path.join(work, `${name}.mjs`)
  await esbuild.build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['node:sqlite'],
    logLevel: 'error',
    alias: {
      '@shared': path.join(ROOT, 'src/shared'),
      electron: path.join(ROOT, 'scripts/electron-stub.mjs')
    }
  })
  return import(`file://${out.replace(/\\/g, '/')}`)
}

const web = await bundle(
  'web',
  `export { RemoteWebServer } from './src/main/remote/web'
   export { setPassword, issueSession } from './src/main/remote/auth'`
)
const api = await bundle(
  'api',
  `export { ApiServer } from './src/main/api/server'
   export { closeDb } from './src/main/storage/db'`
)
const util = await bundle('util', `export { readBodyLimited, closeServer } from './src/main/api/http-util'`)

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const timed = async (fn) => {
  const t = Date.now()
  await fn()
  return Date.now() - t
}

try {
  // ------------------------------------------------------------ body decoding (NET-02)
  {
    const text = '你好，世界。'.repeat(25_000) // ~450 KB of three-byte characters
    let seen = null
    const server = http.createServer((req, res) => {
      util
        .readBodyLimited(req, 1024 * 1024, () => new Error('too large'))
        .then((body) => {
          seen = body
          res.end('ok')
        })
        .catch((err) => {
          seen = `ERR ${err.message}`
          res.end('err')
        })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port

    // 7 bytes per write guarantees chunk boundaries fall inside characters.
    const bytes = Buffer.from(text, 'utf8')
    await new Promise((resolve, reject) => {
      const req = http.request({ port, host: '127.0.0.1', method: 'POST', headers: { 'Content-Length': bytes.length } }, (res) => {
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      ;(async () => {
        for (let i = 0; i < bytes.length; i += 7) {
          req.write(bytes.subarray(i, i + 7))
          if (i % 7000 === 0) await new Promise((r) => setImmediate(r))
        }
        req.end()
      })()
    })
    check('multi-byte body round-trips across chunk boundaries', seen === text, `got ${seen?.length} chars, want ${text.length}`)

    // The limit is in bytes: 400 CJK characters are 1200 bytes, so a 1000-byte cap refuses them.
    seen = null
    const small = '汉'.repeat(400)
    await new Promise((resolve) => {
      const small1000 = http.createServer((req, res) => {
        util
          .readBodyLimited(req, 1000, () => new Error('too large'))
          .then((b) => ((seen = b), res.end('ok')))
          .catch((err) => ((seen = `ERR ${err.message}`), res.destroy()))
      })
      small1000.listen(0, '127.0.0.1', () => {
        const r = http.request({ port: small1000.address().port, host: '127.0.0.1', method: 'POST' }, (res) => res.resume())
        r.on('error', () => undefined)
        r.end(small)
        const poll = setInterval(() => {
          if (seen !== null) {
            clearInterval(poll)
            small1000.close()
            small1000.closeAllConnections()
            resolve()
          }
        }, 10)
      })
    })
    check('the body limit counts bytes, not characters', seen === 'ERR too large', String(seen).slice(0, 40))

    server.close()
    server.closeAllConnections()
  }

  // ------------------------------------------------------------ closeServer (NET-01)
  {
    const server = http.createServer(() => {
      /* never answers */
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const sock = net.connect(port, '127.0.0.1')
    await new Promise((r) => sock.once('connect', r))
    sock.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    await new Promise((r) => setTimeout(r, 100))
    const ms = await timed(() => util.closeServer(server, 300))
    check('closeServer cuts a request that never finishes', ms < 1500 && !server.listening, `${ms} ms`)
    sock.destroy()
  }

  // ------------------------------------------------------------ remote web stop() (NET-01)
  {
    const port = await freePort()
    const server = new web.RemoteWebServer()
    web.setPassword('correct horse battery')
    const token = web.issueSession()
    await server.start({ port, invoke: async () => null, mode: 'tunnel' })
    check('remote web server starts', server.running)

    // Two open event streams, as two browser tabs would hold.
    const streams = []
    for (let i = 0; i < 2; i++) {
      const res = await new Promise((resolve, reject) => {
        const r = http.get(
          { port, host: '127.0.0.1', path: '/events', headers: { Cookie: `llmm_session=${encodeURIComponent(token)}` } },
          resolve
        )
        r.on('error', reject)
      })
      res.on('error', () => undefined)
      res.resume()
      streams.push(res)
    }
    await new Promise((r) => setTimeout(r, 100))
    check('event streams are open', streams.every((s) => s.statusCode === 200 && !s.complete))

    const ms = await timed(() => server.stop())
    check('stop() resolves promptly with event streams attached', ms < 2000, `${ms} ms`)
    check('server is not listening afterwards', !server.running)
    // The client set was cleared: nothing to write to, so broadcasting must not throw.
    let broadcastThrew = false
    try {
      server.broadcast('x', {})
    } catch {
      broadcastThrew = true
    }
    check('broadcast after stop is a no-op', !broadcastThrew)
  }

  // ------------------------------------------------------------ api stop() (NET-01)
  {
    const port = await freePort()
    const server = new api.ApiServer()
    await server.start({
      port,
      apiKey: null,
      jitLoad: false,
      exposeToNetwork: false,
      loadModel: async () => undefined,
      listModels: () => []
    })
    // A request whose body never finishes arriving: the server is mid-read, so the connection is busy.
    const sock = net.connect(port, '127.0.0.1')
    await new Promise((r) => sock.once('connect', r))
    sock.on('error', () => undefined)
    sock.write('POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"model":')
    await new Promise((r) => setTimeout(r, 150))

    const ms = await timed(() => server.stop())
    check('ApiServer.stop() resolves with a request still in flight', ms < 4000, `${ms} ms`)
    check('api server is not listening afterwards', !server.running)
    sock.destroy()
  }
} finally {
  // A request that failed is logged, which opens the database; it is closed before its folder goes.
  api.closeDb()
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
