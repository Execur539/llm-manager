/**
 * Checks the small contracts of the chat modules, in plain Node (no app, no windows, no model).
 *
 *   node scripts/chat-check.mjs
 *
 * Fenced blocks and the Markdown export that uses them, what the media server sends and refuses,
 * recall_read's line ranges, the cache of what each message sent, and where a protected
 * conversation's prepared video files end up. The real modules are bundled from source against
 * a throwaway database.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-chat-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_VENDOR_DIR = path.join(work, 'vendor')

// The shared Electron stand-in, plus the one export attachment-store reads at load.
const stub = path.join(work, 'electron-stub.mjs')
fs.writeFileSync(
  stub,
  `export * from ${JSON.stringify(path.join(ROOT, 'scripts/electron-stub.mjs').split(path.sep).join('/'))}\n` +
    'export const nativeImage = { createFromPath: () => { throw new Error("not available in the check") } }\n'
)

let closeDb = () => {}
try {
  const src = (p) => path.join(ROOT, 'src/main', p)
  await build({
    entryPoints: {
      fence: src('chat/fence.ts'),
      exporter: src('chat/export.ts'),
      repo: src('chat/repo.ts'),
      keys: src('protect/keys.ts'),
      db: src('storage/db.ts'),
      media: src('chat/media.ts'),
      cache: src('chat/media-cache.ts'),
      recall: src('chat/recall.ts'),
      store: src('chat/attachment-store.ts')
    },
    splitting: true,
    outdir: work,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    external: ['node:sqlite'],
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
  })
  const load = (name) => import(pathToFileURL(path.join(work, `${name}.js`)).href)
  const { fenceFor, fenced } = await load('fence')
  const { exportChat, writeExport } = await load('exporter')
  const repo = await load('repo')
  const keys = await load('keys')
  const db = await load('db')
  closeDb = db.closeDb
  const media = await load('media')
  const cache = await load('cache')
  const { recallRead } = await load('recall')
  const store = await load('store')

  // ------------------------------------------------------------------ fences
  console.log('fences')
  check('plain text gets the usual three', fenceFor('hello') === '```')
  check('text holding a fence gets a longer one', fenceFor('a ```b``` c') === '````')
  check('the longest run decides', fenceFor('`x` ``` ````` y') === '``````')
  const doc = 'before\n```js\nlet a = 1\n```\nafter'
  const block = fenced(doc, 'md')
  const fenceLines = block.split('\n').filter((l) => /^`{4,}/.test(l))
  check('a document that contains a fence sits inside exactly one outer fence', fenceLines.length === 2 && fenceLines[0] === '````md' && fenceLines[1] === '````', JSON.stringify(fenceLines))

  // ------------------------------------------------------------------ export
  console.log('export')
  const chat = repo.createChat({ title: 'Export check' })
  const now = Date.now()
  repo.appendMessage(chat.id, { id: 'e-user', role: 'user', content: 'run it', createdAt: now })
  repo.appendMessage(chat.id, {
    id: 'e-tool',
    role: 'tool',
    content: 'output with a fence\n```\ninner\n```\nend',
    toolCalls: [{ id: 'c1', name: 'bash', args: { command: 'echo ```x```' } }],
    toolResult: { callId: 'c1', ok: true, content: 'x', truncated: false },
    createdAt: now + 1
  })
  const md = exportChat(chat.id, 'md')
  const outer = md.split('\n').filter((l) => /^`{4,}/.test(l))
  check('tool output and arguments holding fences stay inside their own', outer.length === 4 && outer.every((l) => /^````(json)?$/.test(l)), JSON.stringify(outer))
  check('the inner fence is left as it was', md.includes('\n```\ninner\n```\n'))

  const dir = path.join(work, 'exports')
  fs.mkdirSync(dir)
  const named = writeExport(chat.id, 'md', path.join(dir, 'chat'))
  check('a name with no extension becomes a file with one, not a folder', named === path.join(dir, 'chat.md') && fs.statSync(named).isFile(), named)
  const odd = writeExport(chat.id, 'md', path.join(dir, 'chat.markdown'))
  check('a name with its own extension is kept as typed', odd === path.join(dir, 'chat.markdown') && fs.statSync(odd).isFile(), odd)
  const into = writeExport(chat.id, 'json', dir)
  check('an existing folder gets a generated name inside it', path.dirname(into) === dir && /\.json$/.test(into) && fs.statSync(into).isFile(), into)
  const again = writeExport(chat.id, 'json', dir)
  check('and a second export does not overwrite the first', again !== into && fs.existsSync(into) && fs.existsSync(again))

  // ------------------------------------------------------------------ media server
  console.log('media server')
  const png = Buffer.from('plain bytes')
  const open = media.mediaHeaders({ file: 'a.png', size: png.length, mime: 'image/png', bytes: png })
  check('bytes decrypted to be served are never cached', open['Cache-Control'] === 'no-store', open['Cache-Control'])
  const onDisk = media.mediaHeaders({ file: 'a.png', size: 3, mime: 'image/png' })
  check('a file served as it is on disk keeps its cache header', /max-age=3600/.test(onDisk['Cache-Control']), onDisk['Cache-Control'])
  let bad
  let threw = ''
  try {
    bad = media.handleMediaProtocol(new Request('llmm-media://sent/%E0%A4%A?i=0'))
  } catch (err) {
    threw = String(err)
  }
  check('a malformed escape in the id is a 400, not an exception', !threw && bad?.status === 400, threw || String(bad?.status))
  const missing = media.handleMediaProtocol(new Request('llmm-media://sent/nothing?i=0'))
  check('an id that names nothing is still a 404', missing.status === 404)

  // ------------------------------------------------------------------ recall_read
  console.log('recall_read')
  const lines = Array.from({ length: 30 }, (_, i) => `line number ${i + 1}`)
  const history = [
    { id: 'r1', role: 'user', content: 'start', createdAt: 1 },
    { id: 'r2', role: 'assistant', content: lines.join('\n'), createdAt: 2 }
  ]
  const back = recallRead(history, { id: 'r2', start_line: 10, end_line: 5 }, {})
  check('a range given back to front is read forwards', typeof back === 'string' && /lines 5-10 of 30/.test(back) && back.includes('5: line number 5') && back.includes('10: line number 10'), String(back).slice(0, 120))
  check('and does not point its "More" hint back at itself', typeof back === 'string' && /start_line 11\./.test(back))
  const forward = recallRead(history, { id: 'r2', start_line: 3, end_line: 4 }, {})
  check('an ordinary range is unchanged', typeof forward === 'string' && /lines 3-4 of 30/.test(forward))
  const past = recallRead(history, { id: 'r2', start_line: 50 }, {})
  check('a start past the end says so', typeof past === 'string' && /only 30 lines/.test(past))
  check('an unknown id is reported', /Nothing in this conversation has the id nope/.test(String(recallRead(history, { id: 'nope' }, {}))))

  // ------------------------------------------------------------------ what messages sent
  console.log('the record of what each message sent')
  const c2 = repo.createChat({ title: 'Sent cache' })
  repo.appendMessage(c2.id, { id: 's1', role: 'user', content: 'one', createdAt: now })
  repo.appendMessage(c2.id, { id: 's2', role: 'user', content: 'two', createdAt: now + 1 })
  await cache.persistSent(c2.id, 's1', 'one, with a note from the app')
  await cache.persistSent(c2.id, 's2', 'two, with a note from the app')
  check('what a message sent is held', cache.sentTextFor('s1') === 'one, with a note from the app')
  repo.truncateFrom(c2.id, 's2')
  check('a rewound message is let go', cache.sentTextFor('s2') === undefined && cache.sentTextFor('s1') !== undefined)
  repo.deleteChat(c2.id)
  check('a deleted conversation\'s messages are let go', cache.sentTextFor('s1') === undefined)
  const c3 = repo.createChat({ title: 'Sent cache, second' })
  repo.appendMessage(c3.id, { id: 's3', role: 'user', content: 'three', createdAt: now + 2 })
  await cache.persistSent(c3.id, 's3', 'three')
  cache.forgetSent(['s3', 'never-existed'])
  check('forgetSent drops what it is given and ignores the rest', cache.sentTextFor('s3') === undefined)

  // ------------------------------------------------------------------ prepared video files
  console.log('a video\'s prepared files')
  const scratch = path.join(work, 'scratch')
  fs.mkdirSync(scratch)
  const scratchFiles = (tag) => {
    const clip = path.join(scratch, `${tag}-condensed.mp4`)
    const still = path.join(scratch, `${tag}-still-001.jpg`)
    fs.writeFileSync(clip, Buffer.from(`clip bytes ${tag}`.repeat(100)))
    fs.writeFileSync(still, Buffer.from(`still bytes ${tag}`.repeat(100)))
    return { clip, still }
  }

  const plainChat = repo.createChat({ title: 'plain' })
  const p = scratchFiles('plain')
  const keptPlain = await store.keepPrepared(plainChat.id, { optimised: p.clip, stills: [p.still] })
  check('an unprotected conversation\'s files are moved in as they are', fs.readFileSync(keptPlain.optimised, 'utf8') === `clip bytes plain`.repeat(100) && !keys.isSealedSync(keptPlain.optimised) && !fs.existsSync(p.clip) && !fs.existsSync(p.still))

  const secret = repo.createChat({ title: 'secret' })
  const owner = { kind: 'chat', id: secret.id }
  keys.setRecord(owner, { v: 1, pw: {} })
  keys.holdKey(owner, crypto.randomBytes(32))
  const s = scratchFiles('secret')
  const keptSecret = await store.keepPrepared(secret.id, { optimised: s.clip, stills: [s.still] })
  check('a protected conversation\'s clip is stored encrypted', keys.isSealedSync(keptSecret.optimised) && !fs.readFileSync(keptSecret.optimised).includes('clip bytes'))
  check('and so are its stills', keys.isSealedSync(keptSecret.stills[0]))
  check('they read back through the protect layer', keys.readOpenSync(keptSecret.optimised).toString() === 'clip bytes secret'.repeat(100) && keys.readOpenSync(keptSecret.stills[0]).toString() === 'still bytes secret'.repeat(100))
  check('and no plain scratch copy is left behind', !fs.existsSync(s.clip) && !fs.existsSync(s.still))

  const shut = repo.createChat({ title: 'shut' })
  keys.setRecord({ kind: 'chat', id: shut.id }, { v: 1, pw: {} })
  const l = scratchFiles('shut')
  const keptShut = await store.keepPrepared(shut.id, { optimised: l.clip, stills: [l.still] })
  check('a locked conversation has nothing written in plain: the scratch files stay put', keptShut.optimised === l.clip && fs.existsSync(l.clip))
} finally {
  closeDb()
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
