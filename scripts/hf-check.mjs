/**
 * Hugging Face helpers, run against the shipping module.
 *
 *   - A header peek sends a Range request. A server that ignores it answers 200 with the whole
 *     file; that body must not be buffered (a model is gigabytes), only dropped.
 *   - A file name with `#` or `?` in it must be requested as itself, not as a shorter file.
 *   - A rejected token is said to be that, not "HTTP 401".
 *
 *   node scripts/hf-check.mjs
 */

import fs from 'node:fs'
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
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name}${extra ? ` - ${extra}` : ''}`)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-hf-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
const out = path.join(work, 'hf.mjs')
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/downloads/hf.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})
const hf = await import(`file://${out.replace(/\\/g, '/')}`)

const watchdog = setTimeout(() => {
  console.log('  FAIL  the check hung')
  process.exit(1)
}, 25_000)

try {
  console.log('\nThe URL a file is fetched from')
  {
    const base = 'https://huggingface.co/owner/repo/resolve/main/'
    check('an ordinary name is unchanged', hf.resolveUrl('owner/repo', 'model-Q4_K_M.gguf') === `${base}model-Q4_K_M.gguf`)
    check('a folder keeps its slash', hf.resolveUrl('owner/repo', 'BF16/model-00001-of-00002.gguf') === `${base}BF16/model-00001-of-00002.gguf`)
    check('a space and a plus are what encodeURI always made them', hf.resolveUrl('owner/repo', 'my model+1.gguf') === `${base}my%20model+1.gguf`)
    check('a # does not start a fragment', hf.resolveUrl('owner/repo', 'a#b.gguf') === `${base}a%23b.gguf`)
    check('a ? does not start a query', hf.resolveUrl('owner/repo', 'a?b.gguf') === `${base}a%3Fb.gguf`)
    const u = new URL(hf.resolveUrl('owner/repo', 'dir/a#b?c.gguf'))
    check('so the whole name arrives as the path', u.pathname.endsWith('/dir/a%23b%3Fc.gguf') && u.search === '' && u.hash === '', u.href)
    check('a repo id is encoded per segment', hf.resolveUrl('own er/re#po', 'm.gguf').startsWith('https://huggingface.co/own%20er/re%23po/resolve/main/'))
  }

  console.log('\nPeeking at a header')
  {
    // A server that ignores Range and sends a "huge" body: 2 MB per second of drip, forever.
    let sentBytes = 0
    let closedEarly = false
    const server = http.createServer((req, res) => {
      if (req.url === '/ranged') {
        // The first bytes of a GGUF file are its magic; an honest 206 with too little to parse is still "no badge".
        res.writeHead(206, { 'Content-Range': 'bytes 0-3/4', 'Content-Length': 4 })
        res.end('GGUF')
        return
      }
      res.writeHead(200, { 'Content-Length': 5 * 1024 * 1024 * 1024 })
      const chunk = Buffer.alloc(64 * 1024, 1)
      const timer = setInterval(() => {
        sentBytes += chunk.length
        res.write(chunk)
      }, 5)
      res.on('close', () => {
        clearInterval(timer)
        closedEarly = true
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      const started = Date.now()
      const result = await hf.peekVariantArch({ parts: [{ filename: 'm.gguf', bytes: 4096, url: `http://127.0.0.1:${port}/whole`, sha256: null }] }, null)
      check('a server that ignores Range gives no result', result === null)
      check('and returns promptly instead of reading the file', Date.now() - started < 3000, `${Date.now() - started} ms`)
      await new Promise((r) => setTimeout(r, 200))
      check('the body was cancelled, not drained', closedEarly && sentBytes < 64 * 1024 * 1024, `${sentBytes} bytes sent, closed ${closedEarly}`)
      const tiny = await hf.peekVariantArch({ parts: [{ filename: 'm.gguf', bytes: 4, url: `http://127.0.0.1:${port}/ranged`, sha256: null }] }, null)
      check('a real 206 is still read (and a header too short to parse is simply no result)', tiny === null)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }

  console.log('\nListing a repo')
  {
    const realFetch = globalThis.fetch
    const answer = (status) => {
      globalThis.fetch = async () => new Response('{}', { status })
    }
    try {
      answer(401)
      let msg = ''
      await hf.listFiles('owner/repo', 'hf_bad').catch((e) => (msg = e.message))
      check('a rejected token is said to be that', /rejected the token|private/i.test(msg), msg)
      answer(403)
      msg = ''
      await hf.listFiles('owner/repo', null).catch((e) => (msg = e.message))
      check('a gated repo still says so', /gated/.test(msg), msg)
      answer(500)
      msg = ''
      await hf.listFiles('owner/repo', null).catch((e) => (msg = e.message))
      check('anything else keeps its status', /HTTP 500/.test(msg), msg)
      // Offline: undici rejects with a bare TypeError("fetch failed"); a timeout with a TimeoutError.
      globalThis.fetch = async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND huggingface.co') })
      }
      let offline = null
      await hf.listFiles('owner/repo', null).catch((e) => (offline = e))
      check('offline, a file listing says Hugging Face could not be reached', /Could not reach Hugging Face/.test(offline?.message ?? ''), offline?.message)
      check('and the original error is kept as the cause', /ENOTFOUND/.test(offline?.cause?.cause?.message ?? ''), String(offline?.cause))
      offline = null
      await hf.searchModels('llama', null).catch((e) => (offline = e))
      check('offline, a search says so too, not "fetch failed"', /Could not reach Hugging Face/.test(offline?.message ?? '') && !/fetch failed/.test(offline.message), offline?.message)
      globalThis.fetch = async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      offline = null
      await hf.searchModels('llama', null).catch((e) => (offline = e))
      check('a timeout says Hugging Face took too long', /took too long/.test(offline?.message ?? ''), offline?.message)
      globalThis.fetch = async () => new Response(JSON.stringify([{ path: 'dir/a#b.gguf', type: 'file', size: 10 }, { path: 'readme.md', type: 'file' }]), { status: 200 })
      const files = await hf.listFiles('owner/repo', null)
      check('a listed file with # in its name gets a URL that reaches it', files.length === 1 && files[0].url.endsWith('/resolve/main/dir/a%23b.gguf'), JSON.stringify(files))
    } finally {
      globalThis.fetch = realFetch
    }
  }
} finally {
  clearTimeout(watchdog)
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* swept with the temp folder */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
