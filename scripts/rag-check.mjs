/**
 * Checks document extraction, chunking and ingestion, in plain Node (no app, no windows, no model).
 *
 *   node scripts/rag-check.mjs
 *
 * PDFs and text files are built here from bytes, and the embedding server is a small local HTTP
 * stand-in, so what runs is the app's own extraction, batching, progress, cancellation and
 * retrieval code against a throwaway database.
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-rag-'))
const vendor = path.join(work, 'vendor')
fs.mkdirSync(path.join(vendor, 'models'), { recursive: true })
fs.writeFileSync(path.join(vendor, 'models', 'embedding.gguf'), 'not a model')
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_VENDOR_DIR = vendor
delete process.env.LLMM_MOCK_LLAMA

let server
let closeDb = () => {}
try {
  await build({
    entryPoints: {
      rag: path.join(ROOT, 'src/main/rag/index.ts'),
      db: path.join(ROOT, 'src/main/storage/db.ts'),
      repo: path.join(ROOT, 'src/main/chat/repo.ts'),
      keys: path.join(ROOT, 'src/main/protect/keys.ts')
    },
    splitting: true,
    outdir: work,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    external: ['node:sqlite'],
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
  })
  const rag = await import(pathToFileURL(path.join(work, 'rag.js')).href)
  closeDb = (await import(pathToFileURL(path.join(work, 'db.js')).href)).closeDb
  const repo = await import(pathToFileURL(path.join(work, 'repo.js')).href)
  const keys = await import(pathToFileURL(path.join(work, 'keys.js')).href)
  const db = await import(pathToFileURL(path.join(work, 'db.js')).href)
  const wellFormed = (s) => s.isWellFormed()

  // ------------------------------------------------------------------ text files
  console.log('text files')
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('héllo wörld', 'utf16le')])
  check('UTF-16 little-endian with a mark is decoded', rag.decodeTextFile(utf16le) === 'héllo wörld')
  const utf16be = Buffer.from(Buffer.from('héllo wörld', 'utf16le')).swap16()
  check('UTF-16 big-endian with a mark is decoded', rag.decodeTextFile(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be])) === 'héllo wörld')
  check('a UTF-8 mark is not part of the text', rag.decodeTextFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('plain')])) === 'plain')
  check('ordinary UTF-8 is unchanged', rag.decodeTextFile(Buffer.from('naïve café 😀')) === 'naïve café 😀')
  let refused = false
  try {
    rag.decodeTextFile(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(600), Buffer.from('rest')]), 'tool.bin')
  } catch (err) {
    refused = /binary/.test(String(err))
  }
  check('a real binary is still refused', refused)
  const refuses = (buf) => {
    try {
      rag.decodeTextFile(buf, 'thing')
      return false
    } catch (err) {
      return /binary/.test(String(err))
    }
  }
  console.log('archives and other high-entropy files are not text')
  check('a gzip file is refused', refuses(zlib.gzipSync(Buffer.from('the quick brown fox '.repeat(500)))))
  check('so is 100 KB of random bytes', refuses(crypto.randomBytes(100_000)))
  check('so is a zip header', refuses(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml'), crypto.randomBytes(2000)])))
  check('so is a PNG', refuses(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR'), Buffer.alloc(40)])))
  check('and compressed data whatever its first bytes', refuses(Buffer.concat([Buffer.from('xx'), zlib.deflateRawSync(crypto.randomBytes(5000))])))
  const accented = Array.from({ length: 800 }, (_, i) => (i % 50 === 0 ? 'é' : 'a')).join('')
  check('UTF-8 with emoji is still text', rag.decodeTextFile(Buffer.from('log line 😀\n'.repeat(500))).startsWith('log line 😀'))
  check('a Windows-1252 file with some accents is still text', rag.decodeTextFile(Buffer.from(accented, 'latin1')).length === 800)
  check('a log with terminal colour codes is still text', rag.decodeTextFile(Buffer.from('\u001b[31mERROR\u001b[0m something failed\n'.repeat(200))).includes('ERROR'))
  check('prose that happens to begin with MZ or GIF8 is still text', rag.decodeTextFile(Buffer.from('MZ-80K service manual, GIF8 notes')).startsWith('MZ-80K'))
  check('a file with tabs and form feeds is still text', rag.decodeTextFile(Buffer.from('a\tb\f\nc\r\n'.repeat(100))).startsWith('a\tb'))

  // ------------------------------------------------------------------ PDFs
  console.log('PDFs')
  const pdf = (content, { deflate = false } = {}) => {
    const body = deflate ? zlib.deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1')
    return Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n4 0 obj\n'),
      Buffer.from(`<< /Length ${body.length}${deflate ? ' /Filter /FlateDecode' : ''} >>\nstream\n`),
      body,
      Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')
    ])
  }
  const sentence = 'The quick brown fox jumps over the lazy dog'
  const plainText = rag.pdfText(pdf(`BT /F1 12 Tf (${sentence}) Tj ET`))
  check('an uncompressed stream is read', plainText === sentence, plainText)
  const deflated = rag.pdfText(pdf(`BT /F1 12 Tf 72 700 Td (${sentence}) Tj ET`, { deflate: true }))
  check('a deflated stream is read', deflated === sentence, deflated)
  const mixed = rag.pdfText(pdf('BT (First) Tj [(Sec) 20 (ond)] TJ (Third) Tj [(Fourth)] TJ (Fifth) Tj ET', { deflate: true }))
  check('Tj and TJ pieces stay in document order', mixed === 'First Second Third Fourth Fifth', mixed)
  const spaced = rag.pdfText(pdf('BT [(two) -300 (words)] TJ ET'))
  check('a large backwards adjustment is a space', spaced === 'two words', spaced)
  const escapes = rag.pdfText(pdf('BT (a\\\\n b) Tj (c\\(d\\)) Tj (e\\101\\n) Tj (line\\\nwrap) Tj ET'))
  check('an escaped backslash before n is a backslash and an n', escapes.startsWith('a\\n b'), JSON.stringify(escapes))
  check('other escapes are resolved', escapes.includes('c(d)') && escapes.includes('eA') && escapes.includes('linewrap'), JSON.stringify(escapes))
  const hex = rag.pdfText(pdf('BT <48656C6C6F> Tj [<576F726C64>] TJ ET'))
  check('hexadecimal strings are read', hex === 'Hello World', hex)
  const damaged = Buffer.concat([
    Buffer.from('%PDF-1.4\n4 0 obj\n<< /Filter /FlateDecode >>\nstream\n'),
    Buffer.from('this is not deflate data'),
    Buffer.from('\nendstream\nendobj\n5 0 obj\n<< >>\nstream\nBT (still readable) Tj ET\nendstream\nendobj\n')
  ])
  check('a damaged stream does not stop the others', rag.pdfText(damaged) === 'still readable', rag.pdfText(damaged))
  check('a PDF with no text gives nothing', rag.pdfText(pdf('0 0 m 10 10 l S')) === '')

  // ------------------------------------------------------------------ chunking
  console.log('chunking')
  const para = `${'a'.repeat(1599)}😀${'b '.repeat(2000)}😀 ${'c'.repeat(2800)}😀tail`
  const chunks = rag.chunkText(para)
  check('a long paragraph is split into several chunks', chunks.length > 2, `${chunks.length}`)
  check('no chunk holds half an emoji', chunks.every(wellFormed), chunks.filter((c) => !wellFormed(c)).length + ' bad')
  const paragraphs = Array.from({ length: 3 }, (_, i) => `${'x'.repeat(1590)}😀`.repeat(1) + i).join('\n\n')
  check('the overlap between paragraph chunks is not cut mid-emoji', rag.chunkText(paragraphs).every(wellFormed))

  const contained = (list) => list.some((c, i) => list.some((o, j) => i !== j && o.includes(c)))
  const window = rag.chunkText(Array.from({ length: 2900 }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 4)) % 26))).join(''))
  check('a paragraph that ends inside a window gets no redundant tail chunk', window.length === 2 && !contained(window), window.map((c) => c.length).join(','))
  const mixedParas = [
    'a'.repeat(1590),
    'b'.repeat(900),
    'c'.repeat(1599),
    'd'.repeat(700),
    'e'.repeat(1500),
    'f'.repeat(1600),
    'g'.repeat(40)
  ].join('\n\n')
  const mixedChunks = rag.chunkText(mixedParas)
  check('no chunk passes the size cap, whatever overlap is carried', mixedChunks.every((c) => c.length <= 1600), mixedChunks.map((c) => c.length).join(','))
  check('and none of the text is lost', ['a', 'b', 'c', 'd', 'e', 'f', 'g'].every((ch) => mixedChunks.some((c) => c.includes(ch))))
  check('nothing at all gives no chunks', rag.chunkText('').length === 0 && rag.chunkText(' \n\n \t ').length === 0)

  // Dense text costs the embedding model far more tokens per character than English does.
  const cjk = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 31) % 2000))).join('')
  const cjkChunks = rag.chunkText(cjk)
  check('CJK text is cut so no chunk passes the token cap', cjkChunks.length > 3 && cjkChunks.every((c) => rag.embedCost(c) <= 1500), cjkChunks.map((c) => c.length).join(','))
  check('and the pieces overlap, so nothing falls between them', cjkChunks.every((c, i) => i === 0 || cjkChunks[i - 1].includes(c.slice(0, 10))) && cjkChunks.join('').length > cjk.length)
  const emojiCjk = rag.chunkText('日本語😀'.repeat(1500))
  check('the cut never splits an emoji', emojiCjk.length > 1 && emojiCjk.every(wellFormed))
  check('ordinary English is cut exactly as before', rag.chunkText(`${'word '.repeat(300)}\n\n${'text '.repeat(300)}`).length === 2 && rag.embedCost('plain english words') < 7)

  // ------------------------------------------------------------------ the embedding server
  console.log('embedding server start-up')
  const started = Date.now()
  let startError = ''
  try {
    await rag.embeddings.ensure('cpu')
  } catch (err) {
    startError = err instanceof Error ? err.message : String(err)
  }
  check('a missing llama-server is refused quickly and clearly', /llama.cpp runtime .*not installed/.test(startError) && /fetch-vendor llama/.test(startError) && Date.now() - started < 5000, startError)
  check('and leaves nothing half-started behind', rag.embeddings.child === null && rag.embeddings.port === null)

  // ------------------------------------------------------------------ ingestion and retrieval
  console.log('ingestion')
  let requests = 0
  let dim = 3
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      requests++
      const input = JSON.parse(body).input
      const data = input.map((text) => ({ embedding: Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : text.length % 7 === i ? 0.5 : 0.1)) }))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ data }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  rag.embeddings.ensure = async () => port

  const collection = rag.createCollection('check')
  const doc = path.join(work, 'doc.txt')
  fs.writeFileSync(doc, Array.from({ length: 90 }, (_, i) => `Paragraph ${i}. ${'word '.repeat(300)}`).join('\n\n'))

  const seen = []
  const first = await rag.ingestDocument(doc, 'cpu', { collectionId: collection.id }, { onProgress: (d, t) => seen.push([d, t]) })
  check('progress is reported more than once', seen.length > 1, JSON.stringify(seen))
  check('progress rises to the total', seen.every((p, i) => i === 0 || p[0] > seen[i - 1][0]) && seen[seen.length - 1][0] === seen[seen.length - 1][1] && seen[seen.length - 1][1] === first.chunks)
  check('the document was stored', rag.listDocuments({ collectionId: collection.id }).length === 1)

  const before = requests
  const controller = new AbortController()
  const calls = []
  let aborted = ''
  try {
    await rag.ingestDocument(doc, 'cpu', { collectionId: collection.id }, {
      signal: controller.signal,
      onProgress: (d) => {
        calls.push(d)
        controller.abort()
      }
    })
  } catch (err) {
    aborted = err?.name ?? String(err)
  }
  check('aborting stops ingestion', aborted === 'AbortError', aborted)
  check('no batch is sent after the abort', requests - before === 1 && calls.length === 1, `${requests - before} requests, ${calls.length} progress calls`)
  check('nothing is stored for an abandoned document', rag.listDocuments({ collectionId: collection.id }).length === 1)

  console.log('a refused request says why')
  const refusing = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.statusCode = 500
      res.end('{"error":{"message":"input (1200 tokens) is too large to process. increase the physical batch size"}}')
    })
  })
  await new Promise((r) => refusing.listen(0, '127.0.0.1', r))
  const realEnsure = rag.embeddings.ensure
  rag.embeddings.ensure = async () => refusing.address().port
  let refusal = ''
  try {
    await rag.embeddings.embed(['text'], 'cpu')
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err)
  }
  rag.embeddings.ensure = realEnsure
  await new Promise((r) => refusing.close(r))
  check('the error carries the server\'s own words', /HTTP 500/.test(refusal) && /too large to process/.test(refusal), refusal)
  const ragSource = fs.readFileSync(path.join(ROOT, 'src/main/rag/index.ts'), 'utf8')
  check('the embedding server is started with room for a full chunk', /'--batch-size', '2048'/.test(ragSource) && /'--ubatch-size', '2048'/.test(ragSource))

  console.log('retrieval')
  const hits = await rag.retrieve('Paragraph 3', 'cpu', { collectionId: collection.id }, 5)
  check('chunks are found', hits.length === 5 && hits.every((h) => Number.isFinite(h.score)), JSON.stringify(hits.map((h) => h.score)))
  // A second document embedded by a "different model" (another vector length) in the same collection.
  dim = 5
  const other = path.join(work, 'other.txt')
  fs.writeFileSync(other, 'A short note that was embedded with another model.')
  await rag.ingestDocument(other, 'cpu', { collectionId: collection.id })
  dim = 3
  const all = await rag.retrieve('Paragraph 3', 'cpu', { collectionId: collection.id }, 500)
  check('a chunk whose vector has another length is not scored', !all.some((h) => h.filename === 'other.txt') && all.length === first.chunks, `${all.length} results`)
  check('each hit comes back with its filename and text, best first', all[0].filename === 'doc.txt' && all[0].text.startsWith('Paragraph') && all.every((h, i) => i === 0 || h.score <= all[i - 1].score))
  check('the top few are the front of the full ranking', JSON.stringify(hits) === JSON.stringify(all.slice(0, 5)))

  console.log("a conversation's own documents")
  const chat = repo.createChat({ title: 'docs' })
  const chatDoc = path.join(work, 'chat-doc.txt')
  fs.writeFileSync(chatDoc, 'Notes that belong to one conversation only.')
  await rag.ingestDocument(chatDoc, 'cpu', { chatId: chat.id })
  const chatHits = await rag.retrieve('notes', 'cpu', { chatId: chat.id }, 5)
  check("a conversation's document is retrieved by its chat", chatHits.length === 1 && chatHits[0].filename === 'chat-doc.txt')
  const count = (table) => db.get(`SELECT COUNT(*) AS n FROM ${table}`).n
  const chunksBefore = count('chunks')
  repo.deleteChat(chat.id)
  check('deleting the conversation deletes its documents', db.get('SELECT COUNT(*) AS n FROM documents WHERE chat_id = ?', chat.id).n === 0)
  check('and their chunks and vectors', count('chunks') === chunksBefore - 1 && count('embeddings') === count('chunks'))
  check("a collection's documents are untouched by it", rag.listDocuments({ collectionId: collection.id }).length === 2)

  const locked = repo.createChat({ title: 'locked' })
  keys.setRecord({ kind: 'chat', id: locked.id }, { v: 1, pw: {} })
  let lockedErr = ''
  try {
    await rag.retrieve('notes', 'cpu', { chatId: locked.id }, 5)
  } catch (err) {
    lockedErr = err?.name ?? String(err)
  }
  check('asking a locked conversation is refused plainly, not answered with nothing', lockedErr === 'LockedError', lockedErr)
} finally {
  server?.close()
  closeDb()
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
