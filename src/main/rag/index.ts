/**
 * RAG: document extraction, chunking, embedding and retrieval.
 *
 * Two shapes, both decided in Round 10: quick per-chat file drops for one-offs, and named
 * reusable collections attachable to any chat.
 *
 * Embeddings come from a second llama-server running the small bundled embedding model, kept
 * resident alongside the chat model. That is the one exception to one-model-at-a-time — it is
 * ~100 MB and reloading it per query would make RAG unusable.
 *
 * Vector search is brute-force cosine over Float32 blobs. For a local library measured in
 * thousands of chunks that is microseconds, and it avoids a native vector extension.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, ChildProcess } from 'node:child_process'
import net from 'node:net'
import zlib from 'node:zlib'
import { safeSlice } from '../chat/quick-compact'
import { stopOrTimeoutScope } from '../stop-or-timeout'
import { all, get, run, transaction } from '../storage/db'
import {
  LockedError,
  chatBox,
  collectionBox,
  forgetOwner,
  isLocked,
  plainBox,
  primeRecord,
  statusOf,
  type Box
} from '../protect/keys'
import { childEnv, embeddingModelPath, llamaServerPath } from '../runtime/binaries'
import type { Backend } from '@shared/types'

export interface DocumentRecord {
  id: string
  collectionId: string | null
  chatId: string | null
  filename: string
  path: string
  mime: string | null
  bytes: number
  chunks: number
}

export interface RetrievedChunk {
  documentId: string
  filename: string
  ord: number
  text: string
  score: number
}

// ---------------------------------------------------------------- embedding server

const EMBED_BATCH = 32
const EMBED_REQUEST_TIMEOUT_MS = 120_000

/**
 * A dedicated llama-server for the embedding model. Separate from the chat runtime so a
 * chat-model hot-swap does not tear down RAG mid-query.
 */
class EmbeddingService {
  private child: ChildProcess | null = null
  private port: number | null = null
  private starting: Promise<number> | null = null
  private modelPath: string | null = null

  async ensure(backend: Backend): Promise<number> {
    const wanted = embeddingModelPath()
    if (this.port && this.child && this.modelPath === wanted) return this.port
    if (this.starting) return this.starting

    this.starting = (async () => {
      await this.stop()
      if (!fs.existsSync(wanted)) {
        throw new Error(
          `The bundled embedding model is missing (expected at ${wanted}). Run \`npm run fetch-vendor\` in a development checkout, or reinstall the app.`
        )
      }

      const port = await freePort()

      // Same stand-in as the chat runtime when running under test: the embedding server is a
      // second llama-server process, so it needs the same seam or RAG cannot be exercised
      // without a GPU.
      const useMock = process.env.LLMM_MOCK_LLAMA === '1'
      const exe = useMock ? process.execPath : llamaServerPath(backend)
      const mockScript = process.env.LLMM_MOCK_SCRIPT ?? ''
      // Said here, in words, rather than surfacing later as a bare spawn ENOENT.
      if (!fs.existsSync(exe)) {
        throw new Error(`The llama-server needed for document search is missing (expected at ${exe}).`)
      }

      const child = spawn(
        exe,
        [
          ...(useMock ? [mockScript] : []),
          '--model', wanted,
          '--host', '127.0.0.1',
          '--port', String(port),
          '--embeddings',
          // Embedding models are tiny; keep them off the GPU so they never compete with
          // the chat model for VRAM.
          '--n-gpu-layers', '0',
          '--ctx-size', '8192',
          // The server's default micro-batch is 512 tokens, and it refuses a single input that does
          // not fit one. A chunk of dense text (CJK, Cyrillic, minified code) can pass that, which
          // failed the whole document. 2048 is what the embedding model is trained for.
          '--batch-size', '2048',
          '--ubatch-size', '2048'
        ],
        {
          windowsHide: true,
          env: useMock ? { ...childEnv(), ELECTRON_RUN_AS_NODE: '1' } : childEnv()
        }
      )
      this.child = child

      /*
       * The child's pipes are read, not just opened.
       *
       * spawn defaults stdio to 'pipe', and llama-server logs every request it serves. Nothing
       * consumed either stream here, so once the OS buffer filled — 64 KB, which is a few
       * minutes of ingestion — the server blocked on its next write and stayed blocked. RAG
       * stopped working with no error anywhere: requests simply never came back.
       */
      let log = ''
      const capture = (d: Buffer): void => {
        log = `${log}${d.toString()}`.slice(-8192)
      }
      child.stdout?.on('data', capture)
      child.stderr?.on('data', capture)

      /*
       * Neither handler may touch a newer child's state.
       *
       * An old server exiting after a restart used to clear the new one's port, and a failed
       * spawn raised an 'error' event that nothing here was listening for.
       */
      let spawnError: Error | null = null
      child.once('error', (err) => {
        spawnError = err
        if (this.child === child) {
          this.child = null
          this.port = null
        }
      })
      child.on('exit', () => {
        if (this.child === child) {
          this.child = null
          this.port = null
        }
      })

      let healthy = false
      const deadline = Date.now() + 120000
      while (Date.now() < deadline) {
        if (spawnError) {
          throw new Error(`The embedding server could not be started: ${(spawnError as Error).message}`)
        }
        if (child.exitCode !== null) {
          throw new Error(`Embedding server exited (${child.exitCode})\n${log.slice(-1000)}`)
        }
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
          if (res.ok) {
            healthy = true
            break
          }
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 400))
      }

      /*
       * A timeout is a failure, not a start.
       *
       * The loop used to fall through on expiry and record the port regardless, so a server that
       * never came up was cached as ready — and every later call failed on connection refused,
       * two minutes after the thing that actually went wrong.
       */
      if (!healthy) {
        await this.stop()
        throw new Error(`Embedding server did not become ready within two minutes.\n${log.slice(-1000)}`)
      }

      this.port = port
      this.modelPath = wanted
      return port
    })()

    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  /**
   * Embed texts in batches, so a large document is never one enormous request.
   *
   * `onProgress` is told how many texts are done after each batch, and `signal` stops the work
   * between batches (and inside a request). Each request also has its own time limit: a server
   * that accepted the connection and then stalled used to hold ingestion open for ever.
   */
  async embed(
    texts: string[],
    backend: Backend,
    opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}
  ): Promise<number[][]> {
    opts.signal?.throwIfAborted()
    const port = await this.ensure(backend)
    const out: number[][] = []
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      opts.signal?.throwIfAborted()
      const slice = texts.slice(i, i + EMBED_BATCH)
      const request = stopOrTimeoutScope(opts.signal, EMBED_REQUEST_TIMEOUT_MS)
      let json: { data: { embedding: number[] }[] }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: slice }),
          signal: request.signal
        })
        if (!res.ok) {
          // The server says why in the body (an input too large, a bad request); a bare status hides it.
          const why = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim()
          // `status` lets the API tell "the model answered and refused this input" from "it is not there".
          throw Object.assign(new Error(`Embedding request failed: HTTP ${res.status}${why ? ` (${safeSlice(why, 0, 300)})` : ''}`), {
            status: res.status
          })
        }
        json = (await res.json()) as { data: { embedding: number[] }[] }
      } finally {
        request.release()
      }
      out.push(...json.data.map((d) => d.embedding))
      opts.onProgress?.(Math.min(i + slice.length, texts.length), texts.length)
    }
    return out
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    this.port = null
    if (!child) return
    await new Promise<void>((resolve) => {
      // Cleared on a clean exit, so a normal stop does not leave a three-second timer holding
      // the process open behind it.
      const giveUp = setTimeout(resolve, 3000)
      child.once('exit', () => {
        clearTimeout(giveUp)
        resolve()
      })
      child.kill()
    })
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (typeof addr === 'object' && addr) {
        const p = addr.port
        srv.close(() => resolve(p))
      } else srv.close(() => reject(new Error('no port')))
    })
    srv.on('error', reject)
  })
}

export const embeddings = new EmbeddingService()

// ---------------------------------------------------------------- extraction

/**
 * The most this will read into memory.
 *
 * Nothing capped it, and both callers hand it whatever the user picked: attaching a multi-gigabyte
 * log to a chat read the whole thing as a Buffer and then doubled it converting to a string. The
 * text is going to be truncated to sixty thousand characters or chunked for embedding either way,
 * so a file this size is already the wrong tool for the job — better to say so than to run out of
 * memory finding out.
 */
const MAX_EXTRACT_BYTES = 128 * 1024 * 1024

async function refuseIfHuge(file: string): Promise<void> {
  const { size } = await fsp.stat(file)
  if (size > MAX_EXTRACT_BYTES) {
    throw new Error(
      `${path.basename(file)} is ${(size / 1e6).toFixed(0)} MB — too large to read as text. ` +
        'Extract the part you need first, or point a document collection at it.'
    )
  }
}

/**
 * Extract text from a document.
 *
 * Plain text is decoded by its byte-order mark (UTF-8, UTF-16 either way) and refused when it
 * looks like a binary. PDF handling is deliberately simple, with no layout or font handling: it
 * reads the text-showing operators out of the page content, inflating compressed streams first.
 * It copes with ordinary text PDFs and gives up honestly on scanned ones rather than returning
 * noise.
 */
export async function extractText(file: string): Promise<string> {
  const ext = path.extname(file).toLowerCase()
  await refuseIfHuge(file)

  if (ext === '.pdf') return extractPdf(file)

  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    throw new Error(
      `${ext} extraction is not implemented. Convert to text or PDF first, or ask the agent to run a converter.`
    )
  }

  return decodeTextFile(await fsp.readFile(file), path.basename(file))
}

/**
 * The text in a file's bytes.
 *
 * The byte-order mark is read first, because UTF-16 is full of zero bytes and the binary check
 * below would refuse it, and because a UTF-8 mark is not part of the text. Only data with no
 * mark is tested for being binary.
 */
export function decodeTextFile(buf: Buffer, name = 'the file'): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.toString('utf16le', 2, 2 + ((buf.length - 2) & ~1))
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Big-endian: swap each pair of bytes into the order Node decodes. Copied, so the input is untouched.
    const swapped = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1))).swap16()
    return swapped.toString('utf16le')
  }

  // Reject binaries rather than embedding garbage.
  const sample = buf.subarray(0, 4096)
  const nullBytes = sample.filter((b) => b === 0).length
  if (nullBytes > sample.length * 0.01 || looksBinary(buf.subarray(0, 8192))) {
    throw new Error(`${name} looks like a binary file, not text.`)
  }
  return buf.toString('utf8')
}

/** The first bytes of the formats most often dropped in by mistake: archives, office files, images, programs. */
/** A -1 matches any byte. */
const BINARY_MAGICS: number[][] = [
  [0x50, 0x4b, 0x03, 0x04], // zip, docx, xlsx, odt, epub, jar
  [0x50, 0x4b, 0x05, 0x06],
  [0x1f, 0x8b], // gzip
  [0x37, 0x7a, 0xbc, 0xaf], // 7z
  [0x52, 0x61, 0x72, 0x21], // Rar!
  [0x42, 0x5a, 0x68, -1, 0x31, 0x41, 0x59], // bzip2 (BZh, a block size, then pi's digits)
  [0xfd, 0x37, 0x7a, 0x58, 0x5a], // xz
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38, -1, 0x61], // GIF (GIF87a, GIF89a)
  [0xd0, 0xcf, 0x11, 0xe0], // old Office (doc, xls)
  [0x4d, 0x5a, -1, 0x00], // MZ: exe, dll (the header's fourth byte is a NUL; plain text starting "MZ" is not)
  [0x7f, 0x45, 0x4c, 0x46] // ELF
]

/**
 * Compressed and other high-entropy files hold few NUL bytes, so the NUL test alone lets them
 * through. A known file signature, a run of control bytes that text never holds, or a decode that
 * is mostly replacement characters all mean the same thing: this is not text.
 */
function looksBinary(sample: Buffer): boolean {
  if (!sample.length) return false
  if (BINARY_MAGICS.some((m) => m.every((b, i) => b === -1 || sample[i] === b))) return true
  let control = 0
  for (const b of sample) {
    // Tab, line feed, form feed, carriage return, backspace and escape (terminal colour codes) are text.
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x08 && b !== 0x1b) control++
  }
  if (control > sample.length * 0.02) return true
  const decoded = sample.toString('utf8')
  let bad = 0
  for (let i = 0; i < decoded.length; i++) if (decoded.charCodeAt(i) === 0xfffd) bad++
  return bad > decoded.length * 0.1
}

async function extractPdf(file: string): Promise<string> {
  const text = pdfText(await fsp.readFile(file))
  if (text.length < 40) {
    throw new Error(
      `Could not extract text from ${path.basename(file)}. It may be a scanned PDF, which needs OCR, ` +
        'or use fonts whose text this simple reader cannot decode.'
    )
  }
  return text
}

/** The most one inflated PDF stream may grow to; a larger one is skipped rather than allowed to fill memory. */
const MAX_PDF_STREAM_BYTES = 64 * 1024 * 1024

/** Streams whose contents are never page text: pictures, embedded fonts, and the file's own indexes. */
const NOT_PAGE_TEXT = /\/Subtype\s*\/Image|\/Length1|\/Type\s*\/(?:XRef|ObjStm)/

/**
 * The raw PDF with its FlateDecode streams replaced by what they inflate to.
 *
 * Page content is compressed in almost every PDF written today, and the text operators are not
 * visible until it is inflated. Each stream is attempted on its own, so one that is damaged or
 * uses another filter is left as it was instead of failing the file.
 */
function inflatePdfStreams(raw: string): string {
  return raw.replace(/stream\r?\n([\s\S]*?)\r?\nendstream/g, (whole, body: string, offset: number) => {
    const before = raw.slice(Math.max(0, offset - 1024), offset)
    const dict = before.slice(before.lastIndexOf('endobj') + 1)
    if (!/\/FlateDecode/.test(dict) || NOT_PAGE_TEXT.test(dict)) return whole
    try {
      return zlib
        .inflateSync(Buffer.from(body, 'latin1'), { maxOutputLength: MAX_PDF_STREAM_BYTES })
        .toString('latin1')
    } catch {
      return whole
    }
  })
}

const PDF_LITERAL = String.raw`\((?:\\[\s\S]|[^\\()])*\)`
const PDF_HEX = String.raw`<[0-9A-Fa-f\s]*>`
const PDF_STRING = `(?:${PDF_LITERAL}|${PDF_HEX})`
/**
 * Text-showing operators, in the one pattern so matches come back in document order:
 * `(string) Tj`, and `[(a) -250 (b)] TJ` where the numbers are adjustments between pieces.
 */
const PDF_SHOW = new RegExp(
  // The lookahead stops a run of digits being split into several numbers, which would make a
  // failed match take exponential time.
  `(${PDF_STRING})\\s*Tj|\\[((?:\\s*(?:${PDF_STRING}|-?[\\d.]+(?![\\d.])))*)\\s*\\]\\s*TJ`,
  'g'
)

/** Text from a PDF's bytes, or an empty string when there is none to be found. */
export function pdfText(buf: Buffer): string {
  const content = inflatePdfStreams(buf.toString('latin1'))
  const pieces: string[] = []
  for (const m of content.matchAll(PDF_SHOW)) {
    if (m[1] !== undefined) {
      pieces.push(decodePdfString(m[1]))
      continue
    }
    let line = ''
    for (const item of m[2].match(new RegExp(`${PDF_STRING}|-?[\\d.]+`, 'g')) ?? []) {
      // A large backwards adjustment is how a PDF writes a space between words.
      if (/^-?[\d.]+$/.test(item)) {
        if (Number(item) <= -200) line += ' '
      } else line += decodePdfString(item)
    }
    pieces.push(line)
  }
  return pieces.join(' ').replace(/\s+/g, ' ').trim()
}

/** One PDF string, literal `(...)` or hexadecimal `<...>`, as text. */
function decodePdfString(s: string): string {
  const body = s.slice(1, -1)
  if (s.startsWith('<')) {
    const hex = body.replace(/\s+/g, '')
    const bytes = Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex')
    return fromPdfBytes(bytes)
  }
  return fromPdfBytes(Buffer.from(unescapePdfString(body), 'latin1'))
}

/**
 * Bytes as text: UTF-16 when the string says so, otherwise one character per byte.
 *
 * Without the font's own character map the bytes of a hex string may be glyph numbers rather
 * than characters. A string that decodes mostly to control characters is that, and is dropped
 * instead of being added to the text as noise.
 */
function fromPdfBytes(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1))).swap16().toString('utf16le')
  }
  const text = bytes.toString('latin1')
  // eslint-disable-next-line no-control-regex
  const control = (text.match(/[\u0000-\u0008\u000e-\u001f\u007f]/g) ?? []).length
  return control > text.length / 4 ? '' : text
}

/** The escapes in a PDF literal string, resolved in one pass so an escaped backslash is never read twice. */
function unescapePdfString(body: string): string {
  const named: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }
  return body.replace(/\\(?:([nrtbf])|([0-7]{1,3})|(\r\n|\r|\n)|([\s\S]))/g, (_m, esc, oct, eol, other) => {
    if (esc) return named[esc]
    if (oct) return String.fromCharCode(parseInt(oct, 8) & 0xff)
    // A backslash before a line break only continues the line.
    if (eol) return ''
    return other
  })
}

// ---------------------------------------------------------------- chunking

const CHUNK_CHARS = 1600
const OVERLAP_CHARS = 200
/** The most a chunk may cost, in estimated tokens; the server is given room for 2048. */
const CHUNK_TOKEN_CAP = 1500

/**
 * What a piece of text costs the embedding model, near enough to stay under its limit by.
 * Plain ASCII takes about a token per three characters; everything else is counted at a whole
 * token per character, which is what Chinese, Japanese and Korean take and is generous for the rest.
 */
export function embedCost(text: string): number {
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return ascii / 3 + (text.length - ascii)
}

/** A chunk cut into pieces that each fit the cap, overlapping a little; one that already fits is returned as it is. */
function fitCost(chunk: string): string[] {
  if (embedCost(chunk) <= CHUNK_TOKEN_CAP) return [chunk]
  const out: string[] = []
  let start = 0
  while (start < chunk.length) {
    let end = start
    let cost = 0
    while (end < chunk.length) {
      const c = chunk.charCodeAt(end) < 128 ? 1 / 3 : 1
      if (cost + c > CHUNK_TOKEN_CAP) break
      cost += c
      end++
    }
    const piece = safeSlice(chunk, start, end).trim()
    if (piece) out.push(piece)
    if (end >= chunk.length) break
    // Step back by the overlap, but always move forward.
    let back = end
    let carried = 0
    while (back > start + 1 && carried < OVERLAP_CHARS) {
      back--
      carried += chunk.charCodeAt(back) < 128 ? 1 / 3 : 1
    }
    start = Math.max(back, start + 1)
  }
  return out
}

/**
 * Split on paragraph boundaries where possible, with overlap so a fact spanning a boundary
 * is still retrievable from at least one chunk.
 */
export function chunkText(text: string): string[] {
  const normalised = text.replace(/\r\n/g, '\n').trim()
  if (normalised.length <= CHUNK_CHARS) return normalised ? fitCost(normalised) : []

  const paragraphs = normalised.split(/\n\s*\n/)
  const chunks: string[] = []
  let current = ''

  const push = (): void => {
    const trimmed = current.trim()
    if (trimmed) chunks.push(trimmed)
    current = ''
  }

  for (const para of paragraphs) {
    if (para.length > CHUNK_CHARS) {
      push()
      // A single huge paragraph gets a sliding window.
      for (let i = 0; i < para.length; i += CHUNK_CHARS - OVERLAP_CHARS) {
        chunks.push(safeSlice(para, i, i + CHUNK_CHARS).trim())
        // The window that reaches the end is the last: another would sit wholly inside it.
        if (i + CHUNK_CHARS >= para.length) break
      }
      continue
    }
    if (current.length + para.length + 2 > CHUNK_CHARS) {
      // The carried overlap shrinks to what still fits beside this paragraph, so no chunk passes the cap.
      const room = Math.min(OVERLAP_CHARS, CHUNK_CHARS - para.length - 2)
      const tail = room > 0 ? safeSlice(current, -room) : ''
      push()
      current = tail ? `${tail}\n\n${para}` : para
    } else {
      current = current ? `${current}\n\n${para}` : para
    }
  }
  push()
  return chunks.filter(Boolean).flatMap(fitCost)
}

// ---------------------------------------------------------------- storage

function toBlob(vector: number[]): Buffer {
  const f32 = new Float32Array(vector)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}

/**
 * Read a stored vector back without assuming anything about how it is laid out in memory.
 *
 * A Float32Array view demands a byte offset that is a multiple of four and enough bytes behind
 * it. Neither is guaranteed here: SQLite hands back a Uint8Array, and where that lands depends
 * on Node's internal buffer pool, while `dim` comes from a column that a change of embedding
 * model can leave disagreeing with the blob beside it. The aligned, long-enough case — which is
 * every case in practice — still takes the zero-copy view; the rest copy rather than throwing a
 * RangeError, or silently scoring against whatever memory happened to follow.
 */
function fromBlob(blob: Buffer | Uint8Array, dim: number): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const usable = Math.min(dim, Math.floor(buf.byteLength / 4))
  if (buf.byteOffset % 4 === 0) return new Float32Array(buf.buffer, buf.byteOffset, usable)

  const aligned = new Uint8Array(usable * 4)
  aligned.set(buf.subarray(0, usable * 4))
  return new Float32Array(aligned.buffer)
}

export function createCollection(name: string): { id: string; name: string } {
  const id = crypto.randomBytes(6).toString('hex')
  run('INSERT INTO collections (id, name, created_at) VALUES (?, ?, ?)', id, name, Date.now())
  return { id, name }
}

export interface CollectionSummary {
  id: string
  name: string
  documents: number
  protected?: boolean
  locked?: boolean
  password?: boolean
}

export function listCollections(): CollectionSummary[] {
  return all<{ id: string; name: string; documents: number; protection: string | null }>(
    `SELECT c.id, c.name, c.protection, COUNT(d.id) AS documents
     FROM collections c LEFT JOIN documents d ON d.collection_id = c.id
     GROUP BY c.id`
  )
    .map((r) => {
      const owner = { kind: 'collection' as const, id: r.id }
      primeRecord(owner, r.protection)
      const status = statusOf(owner)
      if (!status.protected) return { id: r.id, name: r.name, documents: r.documents }
      // A locked collection shows only that it is there.
      return status.locked
        ? { id: r.id, name: 'Locked collection', documents: 0, protected: true, locked: true, password: status.password }
        : { id: r.id, name: collectionBox(r.id).open(r.name), documents: r.documents, protected: true, locked: false, password: status.password }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function deleteCollection(id: string): void {
  run('DELETE FROM collections WHERE id = ?', id)
  forgetOwner({ kind: 'collection', id })
}

/** How a document's text is stored: under its collection's key, or its conversation's, when that is protected. */
function boxOfDocument(collectionId: string | null | undefined, chatId: string | null | undefined): Box {
  if (collectionId) return collectionBox(collectionId)
  if (chatId) return chatBox(chatId)
  return plainBox()
}

/**
 * Ingest one file: extract, chunk, embed, store.
 *
 * `onProgress` hears how many chunks are embedded after each batch; aborting `signal` stops
 * before the next batch, and nothing is stored for a document that did not finish.
 */
export async function ingestDocument(
  file: string,
  backend: Backend,
  target: { collectionId?: string; chatId?: string },
  opts: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {}
): Promise<DocumentRecord> {
  // Checked before the work of reading and embedding it, which could not be stored at the end.
  const box = boxOfDocument(target.collectionId, target.chatId)
  if (box.locked) throw new LockedError(target.collectionId ? 'collection' : 'chat')
  const st = await fsp.stat(file)
  const text = await extractText(file)
  const chunks = chunkText(text)
  if (!chunks.length) throw new Error(`No usable text found in ${path.basename(file)}`)

  const vectors = await embeddings.embed(chunks, backend, { signal: opts.signal, onProgress: opts.onProgress })
  if (vectors.length !== chunks.length) {
    throw new Error(`Embedding count mismatch: ${vectors.length} vectors for ${chunks.length} chunks`)
  }

  const docId = crypto.randomBytes(8).toString('hex')
  const dim = vectors[0]?.length ?? 0

  // Asked again as it is stored: the collection may have been protected while this was being read.
  const store = boxOfDocument(target.collectionId, target.chatId)
  transaction(() => {
    run(
      'INSERT INTO documents (id, collection_id, chat_id, filename, path, mime, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      docId,
      target.collectionId ?? null,
      target.chatId ?? null,
      store.seal(path.basename(file)),
      store.seal(file),
      null,
      st.size,
      Date.now()
    )
    chunks.forEach((piece, i) => {
      const chunkId = `${docId}-${i}`
      run('INSERT INTO chunks (id, document_id, ord, text, tokens) VALUES (?, ?, ?, ?, ?)', chunkId, docId, i, store.seal(piece), Math.ceil(piece.length / 4))
      run('INSERT INTO embeddings (chunk_id, dim, vector, embed_model) VALUES (?, ?, ?, ?)', chunkId, dim, store.sealBlob(toBlob(vectors[i])), 'bundled')
    })
  })

  return {
    id: docId,
    collectionId: target.collectionId ?? null,
    chatId: target.chatId ?? null,
    filename: path.basename(file),
    path: file,
    mime: null,
    bytes: st.size,
    chunks: chunks.length
  }
}

export function listDocuments(filter: { collectionId?: string; chatId?: string }): DocumentRecord[] {
  const rows = filter.collectionId
    ? all<{ id: string; collection_id: string | null; chat_id: string | null; filename: string; path: string; mime: string | null; bytes: number }>(
        'SELECT * FROM documents WHERE collection_id = ? ORDER BY created_at DESC',
        filter.collectionId
      )
    : filter.chatId
      ? all<{ id: string; collection_id: string | null; chat_id: string | null; filename: string; path: string; mime: string | null; bytes: number }>(
          'SELECT * FROM documents WHERE chat_id = ? ORDER BY created_at DESC',
          filter.chatId
        )
      : all<{ id: string; collection_id: string | null; chat_id: string | null; filename: string; path: string; mime: string | null; bytes: number }>(
          'SELECT * FROM documents ORDER BY created_at DESC'
        )

  return rows.flatMap((r) => {
    // A locked collection's or conversation's documents are not listed until it is unlocked.
    const box = boxOfDocument(r.collection_id, r.chat_id)
    if (box.locked) return []
    return [
      {
        id: r.id,
        collectionId: r.collection_id,
        chatId: r.chat_id,
        filename: box.open(r.filename),
        path: box.open(r.path),
        mime: r.mime,
        bytes: r.bytes,
        chunks: get<{ n: number }>('SELECT COUNT(*) AS n FROM chunks WHERE document_id = ?', r.id)?.n ?? 0
      }
    ]
  })
}

export function deleteDocument(id: string): void {
  run('DELETE FROM documents WHERE id = ?', id)
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0
  let na = 0
  let nb = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom === 0 ? 0 : dot / denom
}

/** Retrieve the top-k chunks for a query, scoped to a collection and/or chat. */
export async function retrieve(
  query: string,
  backend: Backend,
  scope: { collectionId?: string; chatId?: string },
  k = 6,
  signal?: AbortSignal
): Promise<RetrievedChunk[]> {
  // Asked of a locked collection: said plainly rather than answered from nothing.
  if (scope.collectionId && isLocked({ kind: 'collection', id: scope.collectionId })) throw new LockedError('collection')
  // A locked conversation on its own gets the same plain answer, not an empty list that reads as "nothing found".
  if (!scope.collectionId && scope.chatId && isLocked({ kind: 'chat', id: scope.chatId })) throw new LockedError('chat')
  const [queryVector] = await embeddings.embed([query], backend, { signal })
  if (!queryVector) return []

  const where: string[] = []
  const params: unknown[] = []
  if (scope.collectionId) {
    where.push('d.collection_id = ?')
    params.push(scope.collectionId)
  }
  if (scope.chatId) {
    where.push('d.chat_id = ?')
    params.push(scope.chatId)
  }
  /*
   * No scope means no results, not every result.
   *
   * An empty WHERE returned every chunk in the database, across every collection — and this is
   * a bridge handler, so it is reachable from a remote session as well as the local UI. A
   * caller that fails to name a scope is asking a question with no answer, and answering it
   * with the entire corpus is the wrong way to be helpful.
   */
  if (!where.length) return []
  const clause = `WHERE ${where.join(' OR ')}`

  /*
   * Ranked on the vectors alone.
   *
   * The text of every chunk used to be read, and decrypted when protected, before anything was
   * scored, only for all but `k` of them to be thrown away. Here only the vector is opened to
   * rank, and the text and filename are fetched and opened for the winners.
   */
  const rows = all<{
    id: string
    document_id: string
    collection_id: string | null
    chat_id: string | null
    ord: number
    dim: number
    vector: Uint8Array
  }>(
    `SELECT c.id, c.document_id, d.collection_id, d.chat_id, c.ord, e.dim, e.vector
     FROM chunks c
     JOIN embeddings e ON e.chunk_id = c.id
     JOIN documents d ON d.id = c.document_id
     ${clause}`,
    ...params
  )

  const q = new Float32Array(queryVector)
  const boxes = new Map<string, Box>()
  const boxFor = (collectionId: string | null, chatId: string | null): Box => {
    const key = `${collectionId ?? ''}/${chatId ?? ''}`
    const box = boxes.get(key) ?? boxOfDocument(collectionId, chatId)
    boxes.set(key, box)
    return box
  }
  const ranked = rows
    .flatMap((r) => {
      const box = boxFor(r.collection_id, r.chat_id)
      if (box.locked) return []
      /*
       * Only vectors of the query's own length are scored.
       *
       * A vector from another embedding model lives in a different space, so comparing it over
       * whatever length the two share gives a number that means nothing and ranks as if it did.
       * Such a chunk is left out of the results until its document is added again.
       */
      const vector = fromBlob(box.openBlob(r.vector), r.dim)
      if (vector.length !== q.length) return []
      return [{ row: r, score: cosine(q, vector) }]
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, k)

  return ranked.flatMap(({ row, score }) => {
    const stored = get<{ text: string; filename: string }>(
      'SELECT c.text, d.filename FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?',
      row.id
    )
    if (!stored) return []
    const box = boxFor(row.collection_id, row.chat_id)
    return [{ documentId: row.document_id, filename: box.open(stored.filename), ord: row.ord, text: box.open(stored.text), score }]
  })
}

/** Format retrieved context for injection, with sources the model can cite. */
export function formatContext(chunks: RetrievedChunk[]): string {
  if (!chunks.length) return ''
  return [
    'Relevant excerpts from the attached documents. Cite the source filename when you use one.',
    '',
    ...chunks.map((c, i) => `[${i + 1}] ${c.filename} (chunk ${c.ord}, similarity ${c.score.toFixed(3)})\n${c.text}`)
  ].join('\n\n')
}
