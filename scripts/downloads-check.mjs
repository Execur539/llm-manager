/**
 * The download queue's failure handling, run against the shipping module with a fake `fetch`.
 *
 * Each of these was a way for a download to misbehave without any error reaching the user:
 *
 *   - Pause, Cancel and Remove did nothing during a retry back-off, and the download resumed
 *     itself.
 *   - A destination that could not be created left the row on "downloading" for good.
 *   - The sweep for abandoned partials looked in a folder nothing ever wrote to, and removing a
 *     row left its bytes behind.
 *   - A pre-allocated file whose resume record was lost was taken for a finished download.
 *   - A range that answered with nothing was asked again forever, without a pause or a limit.
 *   - Queueing the same file twice (or two files with one name) shared one partial.
 *
 * The queue runs against a throwaway database and folder; no network is touched.
 *
 *   node scripts/downloads-check.mjs
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-dl-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
const models = path.join(work, 'models')
fs.mkdirSync(models, { recursive: true })

const out = path.join(work, 'queue.mjs')
await esbuild.build({
  stdin: {
    contents: `export { downloadQueue, renameWithRetry } from './src/main/downloads/queue'
               export { run, get, all } from './src/main/storage/db'`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})
const { downloadQueue: q, renameWithRetry, run, get, all } = await import(`file://${out.replace(/\\/g, '/')}`)
q.setBackoffScale(0.02)

const realFetch = globalThis.fetch
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await cond()) return true
    await sleep(15)
  }
  return false
}
const status = (id) => get('SELECT status, error FROM downloads WHERE id = ?', id)
const idle = () => q.active.size === 0

/** A fetch that records its calls and answers from `respond(method, headers, signal)`. */
function fakeFetch(respond) {
  const calls = []
  globalThis.fetch = async (_url, init = {}) => {
    const call = { method: init.method ?? 'GET', range: init.headers?.Range ?? null }
    calls.push(call)
    return respond(call, init.signal)
  }
  return calls
}
/** Never answers until the request is aborted. */
const hang = (_call, signal) =>
  new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))

const clear = async () => {
  for (const r of all('SELECT id FROM downloads')) {
    q.remove(r.id)
  }
  await waitFor(idle, 1000)
  run('DELETE FROM downloads')
}

// Watchdog: a regression that loops forever must fail the run, not hang it.
const watchdog = setTimeout(() => {
  console.log('  FAIL timed out — something looped or never settled')
  process.exit(2)
}, 25_000)

try {
  // ------------------------------------------------------------ cancel / pause during back-off (NET-03)
  for (const action of ['cancel', 'pause']) {
    const dest = path.join(models, 'o__r', `${action}.gguf`)
    const calls = fakeFetch((call) => {
      if (call.method === 'HEAD') throw new Error('no head')
      throw new Error('connection reset')
    })
    const item = q.enqueue({ repo: 'o/r', filename: `${action}.gguf`, url: `http://x/${action}`, dest, bytesTotal: 1000 })
    const waiting = await waitFor(() => /retrying/.test(status(item.id)?.error ?? ''))
    check(`${action}: a failed attempt reaches its back-off`, waiting)
    const before = calls.length
    if (action === 'cancel') await q.cancel(item.id)
    else q.pause(item.id)
    await sleep(400)
    check(`${action}: no request is made after it`, calls.length === before, `${calls.length - before} extra`)
    check(`${action}: the status stays ${action === 'cancel' ? 'cancelled' : 'paused'}`, status(item.id)?.status === (action === 'cancel' ? 'cancelled' : 'paused'), status(item.id)?.status)
    check(`${action}: nothing is left registered`, idle())
    await clear()
  }

  // The back-off note does not outlive the retry it described.
  {
    const dest = path.join(models, 'o__r', 'noted.gguf')
    let retrying = false
    fakeFetch((call, signal) => {
      if (!retrying) throw new Error('connection reset')
      return hang(call, signal)
    })
    const item = q.enqueue({ repo: 'o/r', filename: 'noted.gguf', url: 'http://x/noted', dest, bytesTotal: 1000 })
    check('a failed attempt writes its back-off note', await waitFor(() => /retrying/.test(status(item.id)?.error ?? '')))
    retrying = true
    check('the note is gone once the next attempt is under way', await waitFor(() => status(item.id)?.error == null && status(item.id)?.status === 'downloading'),
      JSON.stringify(status(item.id)))
    await clear()
  }

  // Remove during a back-off is the same hole.
  {
    const dest = path.join(models, 'o__r', 'removed.gguf')
    const calls = fakeFetch((call) => {
      if (call.method === 'HEAD') throw new Error('no head')
      throw new Error('connection reset')
    })
    const item = q.enqueue({ repo: 'o/r', filename: 'removed.gguf', url: 'http://x/removed', dest, bytesTotal: 1000 })
    await waitFor(() => /retrying/.test(status(item.id)?.error ?? ''))
    const before = calls.length
    q.remove(item.id)
    await sleep(400)
    check('remove during back-off stops the download', calls.length === before && idle() && !status(item.id))
    await clear()
  }

  // ------------------------------------------------------------ finished file held by a scanner
  {
    const busy = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code })
    let calls = 0
    await renameWithRetry('a', 'b', {
      delayMs: 1,
      rename: async () => {
        if (++calls < 4) throw busy(calls === 1 ? 'EPERM' : calls === 2 ? 'EBUSY' : 'EACCES')
      }
    })
    check('a rename held by a scanner is retried until it goes through', calls === 4, String(calls))

    calls = 0
    const held = await renameWithRetry('a', 'b', { delayMs: 1, tries: 5, rename: async () => { calls++; throw busy('EPERM') } }).catch((e) => e)
    check('and gives the error up once the tries are spent', held?.code === 'EPERM' && calls === 5, String(calls))

    calls = 0
    const gone = await renameWithRetry('a', 'b', { delayMs: 1, rename: async () => { calls++; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } }).catch((e) => e)
    check('an error that waiting cannot fix is not retried', gone?.code === 'ENOENT' && calls === 1, String(calls))

    calls = 0
    const ac = new AbortController()
    const paused = renameWithRetry('a', 'b', { delayMs: 60_000, signal: ac.signal, rename: async () => { calls++; throw busy('EPERM') } }).catch((e) => e)
    await sleep(20)
    ac.abort()
    const stopped = await Promise.race([paused, sleep(2000).then(() => 'still waiting')])
    check('a pause stops the waiting at once and does not try the rename again', stopped?.code === 'EPERM' && calls === 1, `${stopped?.code ?? stopped} after ${calls} calls`)

    const src = path.join(models, 'rename-src.txt')
    const dst = path.join(models, 'rename-dst.txt')
    fs.writeFileSync(src, 'payload')
    await renameWithRetry(src, dst)
    check('the real rename still moves the file', fs.readFileSync(dst, 'utf8') === 'payload' && !fs.existsSync(src))
    fs.rmSync(dst, { force: true })
  }

  // ------------------------------------------------------------ unwritable destination (NET-04)
  {
    const blocker = path.join(models, 'blocker')
    fs.writeFileSync(blocker, 'a file where a folder is needed')
    fakeFetch(hang)
    const item = q.enqueue({ repo: null, filename: 'x.gguf', url: 'http://x/blocked', dest: path.join(blocker, 'sub', 'x.gguf'), bytesTotal: 10 })
    const failed = await waitFor(() => status(item.id)?.status === 'failed', 3000)
    check('an uncreatable destination fails the row', failed, status(item.id)?.status)
    check('and says why', /disk/i.test(status(item.id)?.error ?? ''), status(item.id)?.error)
    check('and releases its slot', await waitFor(idle, 1000))
    await clear()
  }

  // ------------------------------------------------------------ enqueue de-duplication (NET-08)
  {
    fakeFetch(hang)
    const dest = path.join(models, 'o__r', 'dup.gguf')
    const a = q.enqueue({ repo: 'o/r', filename: 'dup.gguf', url: 'http://x/dup', dest, bytesTotal: 10 })
    const b = q.enqueue({ repo: 'o/r', filename: 'dup.gguf', url: 'http://x/dup', dest, bytesTotal: 10 })
    check('the same file queued twice is one row', a.id === b.id && all('SELECT id FROM downloads').length === 1)
    let message = ''
    try {
      q.enqueue({ repo: 'o/r', filename: 'dup.gguf', url: 'http://x/other', dest, bytesTotal: 10 })
    } catch (err) {
      message = err.message
    }
    check('a different file for the same destination is refused', /same name|already/.test(message) && all('SELECT id FROM downloads').length === 1, message)
    await clear()
  }

  // ------------------------------------------------------------ lost record beside a pre-allocated file (NET-06)
  {
    const dest = path.join(models, 'o__r', 'zeros.gguf')
    const partial = path.join(path.dirname(dest), '.partial', 'zeros.gguf.part')
    fs.mkdirSync(path.dirname(partial), { recursive: true })
    fs.writeFileSync(partial, Buffer.alloc(1000)) // full length, all zeros
    fs.writeFileSync(`${partial}.parts`, '{"url":"http://x/zeros","total":1000,"par') // cut off mid-write
    fs.writeFileSync(`${partial}.prealloc`, '')
    fakeFetch((call) =>
      call.method === 'HEAD'
        ? new Response(null, { headers: { 'content-length': '1000' } })
        : new Response(Buffer.alloc(1000, 0x41), { status: 200 })
    )
    const item = q.enqueue({ repo: 'o/r', filename: 'zeros.gguf', url: 'http://x/zeros', dest, bytesTotal: 1000 })
    const done = await waitFor(() => status(item.id)?.status === 'done', 4000)
    check('the download completes', done, status(item.id)?.status)
    check('a zero-filled pre-allocated file is not kept as the result', done && fs.readFileSync(dest).every((b) => b === 0x41))
    await clear()
  }

  // ------------------------------------------------------------ multi-part: record is atomic, markers cleaned up
  {
    const total = 20 * 1024 * 1024
    const data = Buffer.alloc(total)
    for (let i = 0; i < total; i += 4096) data.writeUInt32LE(i / 4096, i)
    const dest = path.join(models, 'o__r', 'multi.gguf')
    fakeFetch((call) => {
      if (call.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(total), 'accept-ranges': 'bytes' } })
      const m = /bytes=(\d+)-(\d+)/.exec(call.range ?? '')
      return new Response(data.subarray(Number(m[1]), Number(m[2]) + 1), { status: 206 })
    })
    const item = q.enqueue({ repo: 'o/r', filename: 'multi.gguf', url: 'http://x/multi', dest, bytesTotal: total })
    const done = await waitFor(() => status(item.id)?.status === 'done', 8000)
    check('a multi-part download completes with the right bytes', done && fs.readFileSync(dest).equals(data), status(item.id)?.error)
    const left = fs.existsSync(path.join(path.dirname(dest), '.partial')) ? fs.readdirSync(path.join(path.dirname(dest), '.partial')) : []
    check('no resume record or marker is left behind', left.length === 0, left.join(','))
    await clear()
  }

  // ------------------------------------------------------------ a range that returns nothing (NET-07)
  {
    const total = 20 * 1024 * 1024
    const dest = path.join(models, 'o__r', 'empty.gguf')
    const calls = fakeFetch((call) => {
      if (call.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(total), 'accept-ranges': 'bytes' } })
      return new Response('', { status: 206 })
    })
    const item = q.enqueue({ repo: 'o/r', filename: 'empty.gguf', url: 'http://x/empty', dest, bytesTotal: total })
    const failed = await waitFor(() => status(item.id)?.status === 'failed', 15000)
    check('empty ranges end in a failure instead of looping', failed, status(item.id)?.status)
    check('the request count is bounded', calls.length < 200, `${calls.length} requests`)
    await clear()
  }

  // ------------------------------------------------------------ recovery on start
  {
    const row = (id, st) =>
      run(
        'INSERT INTO downloads (id, repo, filename, url, dest, bytes_total, bytes_done, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 10, 0, ?, 1, 1)',
        id,
        null,
        `${id}.gguf`,
        `http://x/${id}.gguf`,
        path.join(models, `${id}.gguf`),
        st
      )
    for (const st of ['queued', 'downloading', 'verifying', 'failed', 'done']) row(`rec-${st}`, st)
    q.recoverOnStart()
    check('interrupted and waiting downloads come back paused', ['queued', 'downloading', 'verifying'].every((st) => status(`rec-${st}`)?.status === 'paused'), JSON.stringify(all('SELECT id, status FROM downloads')))
    check('finished and failed ones are left as they were', status('rec-failed')?.status === 'failed' && status('rec-done')?.status === 'done')
    await clear()
  }

  // ------------------------------------------------------------ partial cleanup (NET-05)
  {
    const mk = (repo, name, text = 'x') => {
      const dir = path.join(models, repo, '.partial')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, name), text)
      return path.join(dir, name)
    }
    const orphanA = mk('a__one', 'old.gguf.part', 'orphan a')
    const orphanB = mk('b__two', 'older.gguf.part', 'orphan b')
    mk('b__two', 'older.gguf.part.parts', '{}')
    const stray = mk('b__two', 'notes.txt', 'not ours')
    const liveA = mk('a__one', 'live.gguf.part', 'paused')
    const liveB = mk('a__one', 'broke.gguf.part', 'failed')
    const topOrphan = mk('', 'legacy.gguf.part', 'legacy')

    const row = (id, file, st) =>
      run(
        'INSERT INTO downloads (id, repo, filename, url, dest, bytes_total, bytes_done, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 10, 0, ?, 1, 1)',
        id,
        null,
        file,
        `http://x/${file}`,
        path.join(models, 'a__one', file),
        st
      )
    row('live', 'live.gguf', 'paused')
    row('broke', 'broke.gguf', 'failed')

    const result = await q.cleanPartials(models)
    check('orphans in every repo folder are removed', !fs.existsSync(orphanA) && !fs.existsSync(orphanB) && !fs.existsSync(topOrphan))
    check('their resume records go with them', !fs.existsSync(`${orphanB}.parts`))
    check('paused and failed downloads keep their partials', fs.existsSync(liveA) && fs.existsSync(liveB))
    check('a file that is not a partial is left alone', fs.existsSync(stray))
    check('the result counts what was reclaimed', result.removed === 4 && result.bytes > 0, JSON.stringify(result))

    // remove() takes the partial with it.
    q.remove('live')
    check('removing a row deletes its partial', await waitFor(() => !fs.existsSync(liveA), 1000))
    check('but not another row\'s', fs.existsSync(liveB))
    await clear()
  }
} finally {
  clearTimeout(watchdog)
  globalThis.fetch = realFetch
  // The database is still open in this process, and Windows will not delete it from under us.
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* the OS temp folder is swept eventually */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
