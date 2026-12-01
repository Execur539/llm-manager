/**
 * Checks for the model layer and the runtime's on-disk state: the GGUF header parser against
 * malformed files, the library scan, the models-folder relocation, the saved-state sweep, the
 * memory-measurement helpers, and the auto-fit CPU-only note.
 *
 * Everything runs against temp folders and synthetic bytes, no Electron, GPU or model needed.
 * Run with `node scripts/runtime-models-check.mjs` (it rebuilds the test bundles first).
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-tests.mjs')], { stdio: 'inherit' })

// Every module that reads the app-data folder at import time gets one that is thrown away after.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-runtime-models-'))
process.env.LLMM_APPDATA_DIR = path.join(SCRATCH, 'appdata')
process.env.LLMM_PORTABLE_DIR = SCRATCH // where the app would say it sits, for the breadcrumb a finished move writes

const { buildGguf } = await import('./e2e/fixtures.mjs')
const { readGguf, extractArchInfo } = await import('./built/gguf.js')
const { isInside } = await import('./built/roots.js')
const { planFit, DEFAULT_CONSTRAINTS } = await import('./built/engine.js')
const sc = await import('./built/stateCache.js')
const { performMove } = await import('./built/relocation.js')
const { shareInFlight } = await import('./built/measure.js')

let pass = 0
let fail = 0
function check(name, cond, extra = '') {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}
function section(title) {
  console.log(`\n${title}`)
}
const rejects = async (promise) => {
  try {
    await promise
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

// ---------------------------------------------------------------- GGUF header

section('GGUF: a malformed header is refused or read safely, never trusted')
{
  const u32 = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(n)
    return b
  }
  const u64 = (n) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(BigInt(n))
    return b
  }
  const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
  const header = (tensorCount, kvCount) => Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensorCount), u64(kvCount)])
  const kvU32 = (key, v) => Buffer.concat([str(key), u32(4), u32(v)])
  const file = path.join(SCRATCH, 'malformed.gguf')
  const read = async (bytes) => {
    fs.writeFileSync(file, bytes)
    return rejects(readGguf(file)).then(async (error) => ({ error, meta: error ? null : await readGguf(file) }))
  }

  const zero = await read(Buffer.concat([header(0, 1), kvU32('general.alignment', 0), Buffer.alloc(64)]))
  check('an alignment of zero is rejected instead of giving a NaN data offset', /alignment/.test(zero.error ?? ''), String(zero.error))
  const odd = await read(Buffer.concat([header(0, 1), kvU32('general.alignment', 48), Buffer.alloc(64)]))
  check('an alignment that is not a power of two is rejected', /alignment/.test(odd.error ?? ''), String(odd.error))
  const good = await read(Buffer.concat([header(0, 1), kvU32('general.alignment', 64), Buffer.alloc(64)]))
  check('a real alignment is honoured', !good.error && good.meta.dataOffset % 64 === 0 && Number.isFinite(good.meta.dataOffset), String(good.error))

  const tensor = (nDims) =>
    Buffer.concat([str('t'), u32(nDims), ...Array.from({ length: nDims }, () => u64(1)), u32(0), u64(0)])
  const five = await read(Buffer.concat([header(1, 0), tensor(5), Buffer.alloc(64)]))
  check('a tensor of more than four dimensions is rejected', /rank/.test(five.error ?? ''), String(five.error))
  const four = await read(Buffer.concat([header(1, 0), tensor(4), Buffer.alloc(64)]))
  check('four dimensions are fine', !four.error && four.meta.tensors[0].dims.length === 4, String(four.error))

  // `__proto__` as a key whose value is an array: on a plain object that assignment re-points the prototype.
  const protoKey = Buffer.concat([str('__proto__'), u32(9), u32(4), u64(1), u32(7)])
  const proto = await read(Buffer.concat([header(0, 1), protoKey, Buffer.alloc(64)]))
  check('a key named __proto__ does not re-point the metadata object',
    !proto.error && Object.getPrototypeOf(proto.meta.kv) === null && Array.isArray(Object.getOwnPropertyDescriptor(proto.meta.kv, '__proto__')?.value),
    String(proto.error))
  check('and nothing leaks onto Object.prototype', ({}).constructor === Object && !('0' in Object.prototype))

  const huge = await read(Buffer.concat([header(2 ** 40, 0), Buffer.alloc(64)]))
  check('a tensor count the file cannot hold is rejected up front', /exceed/.test(huge.error ?? ''), String(huge.error))
  const manyKv = await read(Buffer.concat([header(0, 2 ** 40), Buffer.alloc(64)]))
  check('so is a metadata count', /exceed/.test(manyKv.error ?? ''), String(manyKv.error))

  // Layers: the engine marks (il + 1) % interval === 0 as attention, which is floor(n / interval).
  fs.writeFileSync(file, buildGguf({ blockCount: 61, fullAttentionInterval: 4 }))
  const hybrid = extractArchInfo(await readGguf(file))
  check('a hybrid model counts floor(blocks / interval) attention layers', hybrid.attentionLayers === 15, String(hybrid.attentionLayers))
  const manual = Array.from({ length: 61 }, (_, il) => il).filter((il) => (il + 1) % 4 === 0).length
  check('which is what the engine places', hybrid.attentionLayers === manual)
}

// ---------------------------------------------------------------- roots

section('isInside: a folder that merely starts with dots is inside')
{
  const base = path.resolve(SCRATCH, 'Models')
  check('a folder named ..old is inside', isInside(path.join(base, '..old', 'a.gguf'), base))
  check('a sibling sharing the prefix is not', !isInside(path.join(`${base}2`, 'a.gguf'), base))
  check('the parent is not', !isInside(path.dirname(base), base))
  check('a path that climbs out is not', !isInside(path.join(base, '..', 'Other', 'a.gguf'), base))
  check('the folder itself is', isInside(base, base))
}

// ---------------------------------------------------------------- library

section('Library: stray shards, projector pairing, and a failing index save')
{
  const lib = await import(`./built/library.js?fresh=${Date.now()}`)
  const P = (...p) => path.join(SCRATCH, 'lib', ...p)

  const strays = [P('x-00002-of-00001.gguf'), P('y-00000-of-00000.gguf'), P('a-00001-of-00002.gguf'), P('a-00002-of-00002.gguf')]
  let entries = []
  let threw = null
  try {
    entries = lib.modelEntries(strays)
  } catch (err) {
    threw = err
  }
  check('stray shard names do not throw', !threw, String(threw))
  check('every entry has a first file to load', entries.length === 3 && entries.every((e) => typeof e.head === 'string' && e.parts.length >= 1))
  const split = entries.find((e) => e.total === 2)
  check('a real split set is still one model', split?.parts.length === 2 && split.head === P('a-00001-of-00002.gguf'))
  const partial = lib.modelEntries([P('p-00002-of-00003.gguf')])
  check('a set missing its first part still has something to point at', partial.length === 1 && partial[0].head === P('p-00002-of-00003.gguf') && partial[0].missing.join() === '1,3')

  const many = [P('gemma.gguf'), P('gemma-mmproj.gguf'), P('llama.gguf')]
  check('a model whose name matches gets its own projector', lib.findMmproj(P('gemma.gguf'), many) === P('gemma-mmproj.gguf'))
  check('another model in the folder does not borrow it', lib.findMmproj(P('llama.gguf'), many) === null)
  const alone = [P('qwen-q4.gguf'), P('mmproj-vision-f16.gguf')]
  check('the only model in a folder takes a differently named projector', lib.findMmproj(P('qwen-q4.gguf'), alone) === P('mmproj-vision-f16.gguf'))
  const sibling = [P('sub', 'qwen.gguf'), P('other', 'mmproj-x.gguf')]
  check('a projector in another folder is never used', lib.findMmproj(P('sub', 'qwen.gguf'), sibling) === null)

  // Sibling versions that share a long name prefix each keep their own projector.
  const versions = [
    P('mistral-small-3.1-24b-q4_k_m.gguf'),
    P('mistral-small-3.2-24b-q4_k_m.gguf'),
    P('mmproj-mistral-small-3.1-24b-f16.gguf'),
    P('mmproj-mistral-small-3.2-24b-f16.gguf')
  ]
  check('sibling versions each get their own projector',
    lib.findMmproj(versions[0], versions) === versions[2] && lib.findMmproj(versions[1], versions) === versions[3])

  // Partial downloads sit in a .partial folder beside each repo's files, not at the top.
  {
    const models = path.join(SCRATCH, 'diskusage')
    const put = (rel, size) => {
      const f = path.join(models, rel)
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, Buffer.alloc(size))
    }
    put('org-repo/.partial/x.gguf.part', 1000)
    put('org-repo/.partial/x.gguf.part.parts', 24)
    put('.partial/y.gguf.part', 100)
    put('other-org-repo/.partial/z.gguf.part.prealloc', 300)
    put('a-folder/deeper/.partial/w.gguf.part.parts.tmp', 40)
    put('org-repo/.partial/notes.txt', 5000) // not one of the queue's files
    put('org-repo/done.gguf', 7)
    const usage = await lib.libraryDiskUsage(models)
    check('the partial-download figure counts every .partial folder', usage.partialBytes === 1464, String(usage.partialBytes))
    check('and the finished models are counted apart', usage.fileCount === 1 && usage.totalBytes === 7)
  }

  // A real scan over a folder with strays, then one whose index cannot be written.
  const dir = path.join(SCRATCH, 'scan')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'ok-Q4_K_M.gguf'), buildGguf())
  fs.writeFileSync(path.join(dir, 'stray-00002-of-00001.gguf'), buildGguf())
  fs.writeFileSync(path.join(dir, 'zero-00000-of-00000.gguf'), buildGguf())
  fs.writeFileSync(path.join(dir, 'mmproj-one.gguf'), buildGguf())
  const scanned = await lib.scanLibrary([dir])
  check('a scan over stray shards completes and lists them', scanned.length === 3, scanned.map((m) => m.filename).join())

  const blocker = path.join(SCRATCH, 'not-a-folder')
  fs.writeFileSync(blocker, 'x')
  process.env.LLMM_APPDATA_DIR = path.join(blocker, 'appdata')
  const broken = await import(`./built/library.js?broken=${Date.now()}`)
  const survived = await broken.scanLibrary([dir])
  check('an index that cannot be written does not lose the scan', survived.length === 3, String(survived.length))
  process.env.LLMM_APPDATA_DIR = path.join(SCRATCH, 'appdata')
  const idx = path.join(SCRATCH, 'appdata', 'model-index.json')
  check('the index, when it is written, goes in whole', !fs.existsSync(`${idx}.tmp`))
}

// ---------------------------------------------------------------- relocation

section('Relocation: never overwrites, never leaves partial files, never loses a link')
{
  const make = (name, files) => {
    const root = path.join(SCRATCH, 'reloc', name)
    for (const [rel, body] of Object.entries(files)) {
      const f = path.join(root, rel)
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, body)
    }
    return root
  }
  const proposal = (from, to) => ({ from, to, appDir: SCRATCH, totalBytes: 1, fileCount: 2, sameVolume: false })
  const never = () => false

  // A file already at the destination.
  {
    const from = make('clash-from', { 'a.gguf': 'new-a', 'sub/b.gguf': 'new-b' })
    const to = make('clash-to', { 'a.gguf': 'precious' })
    const result = await performMove(proposal(from, to), () => undefined, never)
    check('a clashing file stops the move with an error', /already exists/.test(result.error ?? ''), JSON.stringify(result))
    check('the file at the destination is untouched', fs.readFileSync(path.join(to, 'a.gguf'), 'utf8') === 'precious')
    check('nothing else was copied and the source is whole',
      !fs.existsSync(path.join(to, 'sub')) && fs.readFileSync(path.join(from, 'sub/b.gguf'), 'utf8') === 'new-b')
  }

  // A cancel only removes what this run made.
  {
    const from = make('cancel-from', { 'a.gguf': 'A', 'b.gguf': 'B', 'sub/c.gguf': 'C' })
    const to = make('cancel-to', { 'keep.gguf': 'mine' })
    let calls = 0
    const result = await performMove(proposal(from, to), () => undefined, () => ++calls > 2)
    check('a cancel is reported as one', result.cancelled === true && !result.error, JSON.stringify(result))
    check('and removes only the files it copied', fs.readdirSync(to).join() === 'keep.gguf' && fs.readFileSync(path.join(to, 'keep.gguf'), 'utf8') === 'mine')
    check('the source stays', fs.readdirSync(from).length === 3)
  }

  // A failure part way.
  {
    const from = make('fail-from', { 'a.gguf': 'A', 'b.gguf': 'B' })
    const to = path.join(SCRATCH, 'reloc', 'fail-to')
    let seen = 0
    const result = await performMove(proposal(from, to), () => {
      if (++seen === 2) throw new Error('disk went away')
    }, never)
    check('a failure part way is reported', /disk went away/.test(result.error ?? ''), JSON.stringify(result))
    check('and leaves no partial copy behind', !fs.existsSync(to) || fs.readdirSync(to).length === 0)
    check('with the source intact', fs.readdirSync(from).length === 2)
  }

  // The source cannot be fully removed after a verified copy: the copies are the only whole set.
  {
    const from = make('rmfail-from', { 'a.gguf': 'A', 'b.gguf': 'BB', 'sub/c.gguf': 'CCC' })
    const to = path.join(SCRATCH, 'reloc', 'rmfail-to')
    const realRm = fsp.rm
    fsp.rm = async (target) => {
      // What a locked file does: the files before it are gone, then the removal stops.
      fs.rmSync(path.join(target, 'a.gguf'))
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    let result
    try {
      result = await performMove(proposal(from, to), () => undefined, never)
    } finally {
      fsp.rm = realRm
    }
    check('a removal that stops half way keeps every copy at the destination',
      fs.readFileSync(path.join(to, 'a.gguf'), 'utf8') === 'A' && fs.readFileSync(path.join(to, 'b.gguf'), 'utf8') === 'BB' &&
        fs.readFileSync(path.join(to, 'sub/c.gguf'), 'utf8') === 'CCC')
    check('and is a finished move with a warning, not a failure',
      result.done === true && !result.error && /could not be fully removed/.test(result.warning ?? ''), JSON.stringify(result))
    check('the warning names the old folder so the user can clear it by hand',
      (result.warning ?? '').includes(from) && (result.warning ?? '').includes(to), result.warning)
  }

  // A link the copy cannot carry.
  {
    const from = make('link-from', { 'a.gguf': 'A' })
    const outside = make('link-target', { 'x.txt': 'x' })
    let linked = true
    try {
      fs.symlinkSync(outside, path.join(from, 'linked'), 'junction')
    } catch {
      linked = false
    }
    if (linked) {
      const to = path.join(SCRATCH, 'reloc', 'link-to')
      const result = await performMove(proposal(from, to), () => undefined, never)
      check('a link in the folder stops the move', /not a plain file or folder/.test(result.error ?? ''), JSON.stringify(result))
      check('the source and what the link points at are kept', fs.existsSync(path.join(from, 'a.gguf')) && fs.existsSync(path.join(outside, 'x.txt')))
      check('and nothing was copied', !fs.existsSync(to))
    } else {
      console.log('  SKIP  links cannot be created here')
    }
  }

  // The ordinary move still works.
  {
    const from = make('ok-from', { 'a.gguf': 'A', 'sub/b.gguf': 'BB' })
    const to = path.join(SCRATCH, 'reloc', 'ok-to')
    const result = await performMove(proposal(from, to), () => undefined, never)
    check('a clean cross-volume move copies everything and drops the source',
      result.done && !result.error && fs.readFileSync(path.join(to, 'sub/b.gguf'), 'utf8') === 'BB' && !fs.existsSync(from), JSON.stringify(result))
  }
}

// ---------------------------------------------------------------- state cache

section('Saved states: orphans left by a crash are swept, live ones are not')
{
  const dir = path.join(SCRATCH, 'states')
  fs.mkdirSync(dir, { recursive: true })
  const day = 24 * 60 * 60 * 1000
  const old = new Date(Date.now() - 3 * day)
  const touch = (name, aged) => {
    const f = path.join(dir, name)
    fs.writeFileSync(f, 'x')
    if (aged) fs.utimesSync(f, old, old)
    return f
  }
  const stem = (k) => sc.fileStem(k)
  const put = (key, aged) => {
    touch(`${stem(key)}.bin`, aged)
    fs.writeFileSync(path.join(dir, `${stem(key)}.json`), JSON.stringify({ key, fingerprint: 'f', prefixChars: 1, prefixHash: 'h', tokens: 1, bytes: 1, usedAt: 1, savedAt: 1 }))
    if (aged) fs.utimesSync(path.join(dir, `${stem(key)}.json`), old, old)
  }
  put('chat:live', true)
  touch(`${stem('chat:a')}.next.bin`, true)
  touch(`${stem('chat:a')}.next.lk`, true)
  touch(`${stem('chat:a')}.open.bin`, true)
  touch(`${stem('chat:b')}.json.tmp`, true)
  touch(`${stem('chat:c')}.bin`, true)
  const savingNow = touch(`${stem('chat:d')}.next.bin`, false)
  const justRenamed = touch(`${stem('chat:e')}.bin`, false)
  const unrelated = touch('pins.json', true)

  const removed = sc.sweepOrphans(dir)
  check('every stale orphan goes', removed.length === 5, removed.join())
  check('a state with its record stays, however old', sc.readMeta(dir, 'chat:live') !== null)
  check('a save that is being written now stays', fs.existsSync(savingNow))
  check('a state file whose record is about to be written stays', fs.existsSync(justRenamed))
  check('files that are not states are not touched', fs.existsSync(unrelated))
  check('a launch sweep (age limit 0) removes a fresh plain-text save left by a cut-short quit', (() => {
    const left = touch(`${stem('chat:g')}.next.bin`, false)
    const opened = touch(`${stem('chat:g')}.open.bin`, false)
    sc.sweepOrphans(dir, Date.now(), 0)
    return !fs.existsSync(left) && !fs.existsSync(opened) && sc.readMeta(dir, 'chat:live') !== null
  })())
  check('pruning sweeps too', (() => {
    touch(`${stem('chat:f')}.next.bin`, true)
    sc.prune(dir, 1 << 30, new Set())
    return !fs.existsSync(path.join(dir, `${stem('chat:f')}.next.bin`))
  })())
}

// ---------------------------------------------------------------- measure

section('Measurements: a repeated ask shares one run')
{
  const running = new Map()
  let started = 0
  let release
  const gate = new Promise((r) => (release = r))
  const work = async () => {
    started++
    await gate
    return started
  }
  const a = shareInFlight(running, 'k', work)
  const b = shareInFlight(running, 'k', work)
  const other = shareInFlight(running, 'other', async () => 'x')
  release()
  const [ra, rb] = await Promise.all([a, b])
  check('two asks for one plan start one run and get the same answer', started === 1 && ra === 1 && rb === 1, `${started}`)
  check('a different plan is its own run', (await other) === 'x')
  check('once it is over, a new ask starts a new run', (await shareInFlight(running, 'k', async () => 'again')) === 'again' && running.size === 0)
  const failing = shareInFlight(running, 'f', async () => {
    throw new Error('boom')
  })
  check('a failed run is not remembered', (await rejects(failing)) === 'boom' && running.size === 0)
}

// ---------------------------------------------------------------- engine

section('Auto-fit: the CPU-only note says why')
{
  const GB = 1024 ** 3
  const arch = {
    architecture: 'qwen3', name: 'm', blockCount: 32, embeddingLength: 4096, headCount: 32, headCountKv: 8, headDim: 128,
    contextLength: 32768, vocabSize: 32000, quant: 'Q4_K', weightBytes: 4 * GB, perLayerBytes: 3.5 * GB, nonLayerBytes: 0.5 * GB, expertCount: 0
  }
  const snapshot = (gpus) => ({ gpus, totalRam: 64 * GB, freeRam: 40 * GB, cpuName: 'cpu', cpuThreads: 16, backend: gpus.length ? 'cuda' : 'cpu', takenAt: Date.now() })
  const none = planFit(arch, snapshot([]), DEFAULT_CONSTRAINTS)
  check('no card at all: no usable GPU memory', /No usable GPU memory/.test(none.chosen?.rationale?.[0] ?? ''), JSON.stringify(none.chosen?.rationale))
  const full = planFit(arch, snapshot([{ index: 0, name: 'Full', vendor: 'nvidia', totalVram: 8 * GB, freeVram: 0.1 * GB, utilisation: 90, freeIsMeasured: true }]), DEFAULT_CONSTRAINTS)
  check('a card with nothing left says its memory is used', /fully used/.test(full.chosen?.rationale?.[0] ?? ''), JSON.stringify(full.chosen?.rationale))
}

fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
