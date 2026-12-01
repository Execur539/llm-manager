/**
 * Checks for the runtime, hardware and auto-fit fixes that need a real child process or the real
 * module graph rather than a pure function: a load cancelled by an unload, a server killed by a
 * signal, a late exit event from a replaced server, the summariser with no binary, and the
 * auto-fit pieces that decide what llama-server is launched with.
 *
 * Uses the mock server (scripts/mock-llama.mjs) as the child, so no model, GPU or download is
 * involved, and nothing here opens a window. The whole run takes a few seconds.
 *
 *   node scripts/runtime-check.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-runtime-check-'))

// Everything the modules read from the environment is pointed at the scratch folder first.
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_VENDOR_DIR = path.join(work, 'vendor')
process.env.LLMM_MOCK_LLAMA = '1'
process.env.LLMM_MOCK_SCRIPT = path.join(ROOT, 'scripts', 'mock-llama.mjs')
process.env.LLMM_MOCK_READY_MS = '600'

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function section(title) {
  console.log(`\n${title}`)
}

const outdir = path.join(work, 'bundle')
await build({
  entryPoints: {
    llama: path.join(ROOT, 'src/main/runtime/llama.ts'),
    summarizer: path.join(ROOT, 'src/main/runtime/summarizer.ts'),
    gpu: path.join(ROOT, 'src/main/hardware/gpu.ts'),
    engine: path.join(ROOT, 'src/main/autofit/engine.ts'),
    placement: path.join(ROOT, 'src/main/autofit/placement-args.ts'),
    planner: path.join(ROOT, 'src/main/autofit/planner.ts'),
    log: path.join(ROOT, 'src/main/log/index.ts'),
    settings: path.join(ROOT, 'src/main/storage/settings.ts')
  },
  outdir,
  bundle: true,
  splitting: true, // one copy of every shared module, so the logger seen here is the one the runtime uses
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: {
    '@shared': path.join(ROOT, 'src/shared'),
    electron: path.join(ROOT, 'scripts/electron-stub.mjs')
  }
})
const load = (name) => import(new URL(`file:///${path.join(outdir, `${name}.js`).replace(/\\/g, '/')}`).href)

const { LlamaRuntime } = await load('llama')
const { summarizer } = await load('summarizer')
const { applyFreshVram, resolveSystemTool } = await load('gpu')
const { usableDevices, planFit, DEFAULT_CONSTRAINTS } = await load('engine')
const { placementArgs } = await load('placement')
const { saveCorrections, loadCorrections, runtimeStamp } = await load('planner')
const { logger } = await load('log')
const { patchSettings } = await load('settings')
// Saved states are kept beside the models folder; naming one keeps this run out of Electron's paths.
patchSettings({ modelsDir: path.join(work, 'models') })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const GB = 1024 ** 3

const uncaught = []
process.on('uncaughtException', (err) => uncaught.push(err))
// A script that dies on an unexpected error must not pass: report anything uncaught on the way out.
process.on('exit', (code) => {
  if (code === 0 && (uncaught.length || fail)) {
    for (const e of uncaught) console.log(`  FAIL uncaught: ${e?.stack ?? e}`)
    process.exitCode = 1
  }
})

// A model, plan and backend as small as the runtime accepts; the mock server ignores all of it.
const modelFile = path.join(work, 'mock-model.gguf')
fs.writeFileSync(modelFile, 'x')
const model = {
  id: 'm',
  repo: null,
  filename: 'mock-model.gguf',
  path: modelFile,
  bytes: 1,
  arch: null,
  caps: {},
  addedAt: 0,
  lastUsedAt: null,
  favourite: false,
  tags: [],
  quantLabel: null,
  mixedQuant: false
}
const plan = {
  label: 'test',
  contextLength: 4096,
  kvType: 'f16',
  kvTypeV: 'f16',
  gpuLayers: 0,
  totalLayers: 10,
  tensorSplit: [1],
  batchSize: 512,
  flashAttention: true,
  predictedVramPerGpu: [0],
  predictedHostBytes: 0
}

/** Warnings and infos the runtime logs about server exits, so a deliberate stop can be told from a crash. */
const logged = []
const realWarn = logger.warn.bind(logger)
const realInfo = logger.info.bind(logger)
logger.warn = (area, msg, ...rest) => {
  logged.push({ level: 'warn', area, msg })
  return realWarn(area, msg, ...rest)
}
logger.info = (area, msg, ...rest) => {
  logged.push({ level: 'info', area, msg })
  return realInfo(area, msg, ...rest)
}

// ---------------------------------------------------------------- launch arguments (RT-12)
section('Flash attention is always stated')
{
  const on = placementArgs('m.gguf', null, { ...plan, flashAttention: true })
  const off = placementArgs('m.gguf', null, { ...plan, flashAttention: false })
  const at = (args) => args[args.indexOf('--flash-attn') + 1]
  check('on is passed as on', at(on) === 'on')
  check('off is passed as off, not left to llama.cpp to decide', at(off) === 'off', off.join(' '))
}

// ---------------------------------------------------------------- integrated GPUs (RT-11)
section('One definition of an integrated GPU')
{
  const dev = (index, name, vram) => ({
    index,
    name,
    vendor: name.includes('Arc') || name.includes('Intel') ? 'intel' : 'unknown',
    totalVram: vram,
    freeVram: vram,
    utilisation: 0,
    freeIsMeasured: false
  })
  const arc = dev(0, 'Intel(R) Arc(TM) A770 Graphics', 16 * GB)
  const igpu = dev(1, 'Intel(R) UHD Graphics 770', 2 * GB)
  const hw = {
    gpus: [arc, igpu],
    totalRam: 32 * GB,
    freeRam: 16 * GB,
    cpuName: 'cpu',
    cpuThreads: 8,
    backend: 'vulkan',
    takenAt: 0
  }
  const usable = usableDevices(hw).map((g) => g.name)
  check('an Arc A770 beside a UHD iGPU leaves only the Arc usable', usable.length === 1 && usable[0].includes('A770'), usable.join(' | '))
  check('an iGPU alone is still usable', usableDevices({ ...hw, gpus: [igpu] }).length === 1)

  const arch = {
    architecture: 'llama',
    name: 't',
    quant: 'Q4_K',
    blockCount: 32,
    embeddingLength: 4096,
    headCount: 32,
    headCountKv: 8,
    headDim: 128,
    contextLength: 8192,
    vocabSize: 32000,
    expertCount: 0,
    weightBytes: 4 * GB,
    perLayerBytes: 3.8 * GB,
    nonLayerBytes: 0.2 * GB
  }
  const result = planFit(arch, hw, DEFAULT_CONSTRAINTS)
  const planned = (result.chosen?.devices ?? []).map((d) => d.name)
  check('the plan names the same single card', planned.length === 1 && planned[0].includes('A770'), planned.join(' | '))
}

// ---------------------------------------------------------------- refreshing free VRAM (RT-08)
section('A failed VRAM probe does not pass old figures off as fresh')
{
  const card = { index: 0, name: 'GPU', vendor: 'nvidia', totalVram: 8 * GB, freeVram: 3 * GB, utilisation: 10, freeIsMeasured: true }
  const snap = { gpus: [card], totalRam: 32 * GB, freeRam: 1 * GB, cpuName: 'c', cpuThreads: 8, backend: 'cuda', takenAt: 1000 }
  const failed = applyFreshVram(snap, [], 20 * GB, 5000)
  check('free RAM is current', failed.freeRam === 20 * GB)
  check('the VRAM reading keeps its own timestamp', failed.takenAt === 1000)
  check('the cards are untouched', failed.gpus[0].freeVram === 3 * GB)
  const ok = applyFreshVram(snap, [{ ...card, freeVram: 6 * GB, utilisation: 40 }], 20 * GB, 5000)
  check('a real reading updates cards, RAM and timestamp', ok.gpus[0].freeVram === 6 * GB && ok.gpus[0].utilisation === 40 && ok.freeRam === 20 * GB && ok.takenAt === 5000)
  check('a tool that is not at a known path falls back to its bare name', resolveSystemTool('nvidia-smi', [path.join(work, 'nope.exe')]) === 'nvidia-smi')
  const real = path.join(work, 'real.exe')
  fs.writeFileSync(real, '')
  check('a tool at a known path is used by that path', resolveSystemTool('nvidia-smi', [path.join(work, 'nope.exe'), real]) === real)
}

// ---------------------------------------------------------------- stored corrections (RT-13)
section('Dry-run corrections are tied to the llama.cpp build that measured them')
{
  const vendorDir = path.join(process.env.LLMM_VENDOR_DIR, 'llama.cpp', 'cuda')
  fs.mkdirSync(vendorDir, { recursive: true })
  const exe = path.join(vendorDir, 'llama-server.exe')
  fs.writeFileSync(exe, 'build one')
  const entry = { contextLength: 4096, kvType: 'f16', kvTypeV: 'f16', ubatch: 512, flashAttention: true, gpuLayers: 10, cpuMoeLayers: 0, layerSplit: [], offset: [0] }
  const stampOne = runtimeStamp('cuda', exe)
  saveCorrections(model, [entry], stampOne)
  check('read back under the same build', loadCorrections(model, stampOne).length === 1)
  fs.writeFileSync(exe, 'build two, which is a different size')
  const stampTwo = runtimeStamp('cuda', exe)
  check('the stamp changes when the server is replaced', stampOne !== stampTwo)
  check('discarded under a different build', loadCorrections(model, stampTwo).length === 0)
  check('discarded under a different backend', loadCorrections(model, stampOne.replace('cuda', 'vulkan')).length === 0)
}

// ---------------------------------------------------------------- a server killed while it starts (RT-01)
section('A server killed while the app waits for it ends the wait')
{
  const rt = new LlamaRuntime()
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true })
  const started = Date.now()
  setTimeout(() => child.kill(), 300)
  let message = ''
  try {
    await rt.waitForHealth(1, child, () => '')
  } catch (err) {
    message = String(err?.message ?? err)
  }
  const took = Date.now() - started
  check('rejects instead of polling for ten minutes', /exited with signal/.test(message), message)
  check('and promptly', took < 6000, `${took} ms`)
}

// ---------------------------------------------------------------- unload during a load (RT-05, RT-01)
section('An unload during a load cancels it')
{
  const rt = new LlamaRuntime()
  const statuses = []
  rt.on('status', (s) => statuses.push(s.phase))
  const pending = rt.load(model, plan, 'cpu')
  const outcome = pending.then(
    () => 'loaded',
    (err) => String(err?.message ?? err)
  )
  await rt.unload() // before the server exists
  const result = await outcome
  check('the load is refused', /unloaded while it was still starting/.test(result), result)
  check('no server was started for it', rt.child === null && !statuses.includes('starting'), statuses.join(','))
  check('nothing is reported as loaded', rt.loaded === null)

  // And once the server exists but has not reported healthy.
  process.env.LLMM_MOCK_READY_MS = '8000'
  const slow = rt.load(model, plan, 'cpu')
  const slowOutcome = slow.then(
    () => 'loaded',
    (err) => String(err?.message ?? err)
  )
  await sleep(700)
  const child = rt.child
  const t0 = Date.now()
  await rt.unload()
  const slowResult = await slowOutcome
  check('a load whose server is still starting also ends', slowResult !== 'loaded', slowResult)
  check('quickly, not after the health timeout', Date.now() - t0 < 8000, `${Date.now() - t0} ms`)
  check('and its server is gone', !!child && (child.exitCode !== null || child.signalCode !== null))
  process.env.LLMM_MOCK_READY_MS = '600'
}

// ---------------------------------------------------------------- a late exit from a replaced server (RT-02, RT-03)
section('A replaced server cannot clear the new one')
{
  const rt = new LlamaRuntime()
  await rt.load(model, plan, 'cpu')
  const first = rt.child
  const second = await (async () => {
    await rt.load(model, plan, 'cpu')
    return rt.child
  })()
  check('a second server replaced the first', !!first && !!second && first !== second)
  logged.length = 0
  first.emit('exit', null, 'SIGTERM') // the old process's exit, arriving late
  check('the new server is still the current one', rt.child === second)
  check('and still loaded', rt.loaded !== null && rt.loaded.model.id === 'm')
  check('the new server is alive', second.exitCode === null && second.signalCode === null)

  logged.length = 0
  await rt.unload()
  await sleep(100)
  check('a deliberate unload is not logged as a warning', !logged.some((l) => l.level === 'warn' && /llama-server exited/.test(l.msg)), JSON.stringify(logged))
  check('it is logged as a stop', logged.some((l) => l.level === 'info' && /llama-server stopped/.test(l.msg)), JSON.stringify(logged))
  check('nothing is left running', rt.child === null && rt.loaded === null)
}

// ---------------------------------------------------------------- a runtime that was never fetched (FR-1)
section('Loading with no llama-server installed says what to do')
{
  // The real launch path, not the mock; the cpu directory under the scratch vendor folder is empty.
  const mock = process.env.LLMM_MOCK_LLAMA
  delete process.env.LLMM_MOCK_LLAMA
  const rt = new LlamaRuntime()
  const phases = []
  rt.on('status', (s) => phases.push(s.phase))
  let message = ''
  try {
    await rt.load(model, plan, 'cpu')
  } catch (err) {
    message = String(err?.message ?? err)
  }
  process.env.LLMM_MOCK_LLAMA = mock
  check('the error says the runtime is not installed, not a bare ENOENT', /llama\.cpp runtime \(cpu\) is not installed/.test(message) && !/ENOENT/.test(message), message)
  check('it names both the source checkout and the installed app fix', /npm run fetch-vendor llama/.test(message) && /reinstall or download the latest release/.test(message), message)
  check('nothing was announced as starting, and nothing is left loaded', !phases.includes('starting') && rt.loaded === null && rt.child === null, phases.join())
}

// ---------------------------------------------------------------- the summariser with no binary (RT-04)
section('The summariser fails cleanly without a server binary')
{
  let message = ''
  const started = Date.now()
  // Not the mock: the point is a binary that is not there, which is the real launch path.
  delete process.env.LLMM_MOCK_LLAMA
  try {
    await summarizer.ensure(model, { kind: 'cpu', reason: 'test' }, 'cpu')
  } catch (err) {
    message = String(err?.message ?? err)
  }
  await sleep(100)
  check('rejects with the real cause', /could not be started/.test(message), message)
  check('without waiting out the two-minute deadline', Date.now() - started < 10000)
  check('no unhandled error event reached the process', uncaught.length === 0, uncaught.map((e) => e.message).join('; '))
  await summarizer.stop()
}

// ---------------------------------------------------------------- a save asked for as the reply ends
section('A save asked for while the final event is handled does not pause a finished reply')
{
  const rt = new LlamaRuntime()
  let requests = 0
  rt.streamOnce = async function* () {
    requests++
    yield { type: 'text', text: 'all of it' }
    yield { type: 'finish', reason: 'stop' }
  }
  const opts = { cacheKey: 'conv-1', messages: [{ role: 'user', content: 'hi' }] }
  let ran = false
  let outcome = null
  const seen = []
  for await (const ev of rt.streamEvents(opts)) {
    seen.push(ev.type)
    if (ev.type === 'finish') {
      // The consumer reacts to the end of the reply by asking for a save.
      rt.saveDuringTurn('conv-1', async () => void (ran = true)).then((o) => (outcome = o), () => undefined)
    }
  }
  check('the reply is whole and is not continued as a second request', requests === 1 && seen.join() === 'text,finish', `${requests} requests, ${seen.join()}`)
  rt.missTurnSave('conv-1')
  await sleep(20)
  check('the save is answered as missed rather than run against a finished reply', outcome === 'missed' && !ran, `${outcome} ran=${ran}`)

  // The ordinary case still pauses a reply that is being written.
  requests = 0
  let resumedWith = null
  rt.streamOnce = async function* (o) {
    requests++
    if (requests === 1) {
      yield { type: 'text', text: 'part one ' }
      if (!o.signal.aborted) await new Promise((resolve) => o.signal.addEventListener('abort', resolve, { once: true }))
      return
    }
    resumedWith = o
    yield { type: 'text', text: 'and two' }
    yield { type: 'finish', reason: 'stop' }
  }
  let saved = null
  for await (const ev of rt.streamEvents({ cacheKey: 'conv-2', messages: [{ role: 'user', content: 'hi' }] })) {
    if (ev.type === 'text' && ev.text === 'part one ') {
      rt.saveDuringTurn('conv-2', async ({ reply }) => void (saved = reply.content)).catch(() => undefined)
    }
  }
  check('a reply still being written is paused, saved and continued', requests === 2 && saved === 'part one ' && resumedWith?.continueFinal === true, `${requests} ${saved}`)
}

fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
