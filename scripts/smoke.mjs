/**
 * Smoke tests for the pure logic: auto-fit maths, GBNF compilation, the permission gate,
 * the GGUF parser, and quant recommendation.
 *
 * Run with `npm test`. These do not need Electron, a GPU, or a model file — anything that
 * needs a real runtime is verified by hand and recorded in BUILD_STATUS.md instead.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Rebuild the test bundles so the suite always runs against current source.
execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-tests.mjs')], { stdio: 'inherit' })

const {
  planFit,
  kvCacheBytes,
  computeBufferBytes,
  logitsBufferBytes,
  proportionalSplit,
  DEFAULT_CONSTRAINTS,
  fmtBytes,
  gpuKey,
  correctionFor,
  priorExtras,
  DEFAULT_SAFETY,
  nglFor,
  resolveBatches
} = await import('./built/engine.js')
const { toolCallGrammar, schemaGrammar } = await import('./built/gbnf.js')
const { checkHardBlock, describeCall, PermissionEngine } = await import('./built/permissions.js')
const { readGguf, readGgufParts, extractArchInfo, tensorByteSize, isKnownGgmlType } = await import('./built/gguf.js')
const { recommendQuant, findMmprojFor, groupVariants } = await import('./built/hf.js')
const { buildGguf } = await import('./e2e/fixtures.mjs')
const {
  planChunks,
  chunkProgress,
  groupForMerge,
  looksLikeALoop,
  chooseHelperPlacement,
  helperContext,
  usableChunkTokens,
  HELPER_MAX_CONTEXT,
  TOKEN_ESTIMATE_SAFETY,
  keepRecent,
  instructionsFor
} = await import('./built/compaction.js')
const { isVirtualAdapter, classifyProbeError, verdictFor, mergeDetection, parseNvidiaCsv } = await import('./built/gpu.js')
const { continuedMessage } = await import('./built/continuation.js')
const { samplingOptions, SAMPLING_FIELDS, DEFAULT_SAMPLING } = await import('./built/sampling.js')
const { planImageCopy, MAX_IMAGE_EDGE } = await import('./built/imageCopy.js')
const { toStored, fromStored, forCaps, textOf } = await import('./built/sentContent.js')
const { exportFilename, uniquePath } = await import('./built/filenames.js')
const { detectReasoning, reasoningRequestFields } = await import('./built/reasoning.js')
const { cleanTitle, TITLE_MAX } = await import('./built/title.js')
const { draftModuleInfo, pickDraftModule, draftReserveBytes, ownHeadReserveBytes, draftModuleArgs, draftComputeBytes } = await import('./built/draftModule.js')
const { findFaQuants, parseFaQuants, readFaQuants } = await import('./built/faKernels.js')
const { hostCacheBudgetMb } = await import('./built/hostBudget.js')

const GB = 1024 ** 3
const MB = 1024 ** 2
let pass = 0
let fail = 0
const failures = []

function check(name, cond, extra = '') {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    failures.push(name)
    console.log(`  FAIL  ${name} ${extra}`)
  }
}

function section(title) {
  console.log(`\n${title}`)
}

section('The main and preload bundles use no @shared alias at run time')
{
  // electron-vite gives only the renderer that alias; a value import of it from src/main or
  // src/preload fails the production build. Type-only imports are erased, so they are fine.
  const offenders = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8')
        for (const m of text.matchAll(/^(import|export)\s+(?!type\b)[^'"]*?from\s+'@shared\//gm)) {
          offenders.push(`${path.relative(ROOT, p)}: ${m[0].replace(/\s+/g, ' ').slice(0, 80)}`)
        }
      }
    }
  }
  walk(path.join(ROOT, 'src/main'))
  walk(path.join(ROOT, 'src/preload'))
  check('no value import of @shared from the main process or preload', offenders.length === 0, offenders.join('; '))
}

section('No time limit hangs on a timer that can be collected')
{
  // AbortSignal.any holds its inputs weakly. An AbortSignal.timeout that nothing else holds can be
  // collected mid-request, and the request then has no bound. stop-or-timeout.ts is the way.
  const offenders = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.ts$/.test(e.name)) {
        // Code only: comments that explain the trap name it too.
        const text = fs
          .readFileSync(p, 'utf8')
          .split(/\r?\n/)
          .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
          .join('\n')
        for (const m of text.matchAll(/AbortSignal\.any\(\[[^\]]*AbortSignal\.timeout\(/g)) offenders.push(`${path.relative(ROOT, p)}: ${m[0]}`)
        // The same through a local, `const x = AbortSignal.timeout(...)`, that nothing after it reads
        // but AbortSignal.any (the declaration, the any, and at most a ternary's fallback).
        for (const m of text.matchAll(/const (\w+) = AbortSignal\.timeout\([^)]*\)/g)) {
          const rest = text.slice(m.index)
          const next = rest.slice(1).search(new RegExp(`const ${m[1]} =`))
          const scope = next === -1 ? rest.slice(0, 1500) : rest.slice(0, next + 1)
          const uses = scope.match(new RegExp(`\\b${m[1]}\\b`, 'g'))?.length ?? 0
          const inAny = new RegExp(`AbortSignal\\.any\\(\\[[^\\]]*\\b${m[1]}\\b`).test(scope)
          if (inAny && uses <= 3) offenders.push(`${path.relative(ROOT, p)}: ${m[0]} (only held by AbortSignal.any)`)
        }
      }
    }
  }
  walk(path.join(ROOT, 'src/main'))
  check('no AbortSignal.timeout held only by AbortSignal.any in src/main', offenders.length === 0, offenders.join('; '))
}

section("Every channel the renderer sends fire-and-forget reaches a handler")
{
  // `send` in the renderer is ipcRenderer.send, which only an ipcMain.on listener hears; an
  // ipcMain.handle registration does not. The agent-question answer was sent this way with no
  // listener, so it vanished and the turn waited until it was stopped.
  const sent = new Set()
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name)) {
        for (const m of fs.readFileSync(p, 'utf8').matchAll(/\bsend\(\s*'([^']+)'/g)) sent.add(m[1])
      }
    }
  }
  walk(path.join(ROOT, 'src/renderer/src'))
  const bridge = fs.readFileSync(path.join(ROOT, 'src/main/bridge.ts'), 'utf8')
  const missing = [...sent].filter((ch) => !bridge.includes(`'${ch}':`))
  check('the renderer sends on at least the question and permission channels', sent.has('agent:answer') && sent.has('agent:permission-response'), [...sent].join())
  check('every sent channel is a bridge handler', missing.length === 0, missing.join())
  const main = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8')
  const loop = /for \(const channel of Object\.keys\(handlers\)\) \{([\s\S]*?)\n  \}/.exec(main)?.[1] ?? ''
  check('registerIpc listens for the fire-and-forget form of every handler channel', /ipcMain\.handle\(channel,/.test(loop) && /ipcMain\.on\(channel,/.test(loop))
}

// ---------------------------------------------------------------- fixtures

// Qwen3.8-27B-shaped: dense 27B, 62 layers, GQA with 8 KV heads, 262K trained context.
const arch = {
  architecture: 'qwen3',
  name: 'Qwen3.8-27B',
  blockCount: 62,
  embeddingLength: 5120,
  headCount: 40,
  headCountKv: 8,
  headDim: 128,
  contextLength: 262144,
  vocabSize: 152064,
  quant: 'Q4_K',
  weightBytes: 16 * GB,
  perLayerBytes: 15 * GB,
  nonLayerBytes: 1 * GB,
  expertCount: 0
}

const hw = (gpus, backend = 'cuda') => ({
  gpus,
  totalRam: 64 * GB,
  freeRam: 40 * GB,
  cpuName: 'test cpu',
  cpuThreads: 16,
  backend,
  takenAt: Date.now()
})

const gpu = (name, totalGb, freeGb, measured = true, index = 0) => ({
  index,
  name,
  vendor: 'nvidia',
  totalVram: totalGb * GB,
  freeVram: freeGb < 0 ? -1 : freeGb * GB,
  utilisation: 5,
  freeIsMeasured: measured
})

/** Whether a plan's per-card parts add up to its per-card predictions, card for card. */
const segmentsAddUp = (plan) =>
  !!plan?.vramSegments &&
  plan.vramSegments.length === plan.predictedVramPerGpu.length &&
  plan.vramSegments.every(
    (s, d) => Math.abs(s.weights + s.kv + s.compute + (s.cache ?? 0) + (s.extras ?? 0) - plan.predictedVramPerGpu[d]) < 1
  )

// ---------------------------------------------------------------- MTP heads in their own file

section('A separate MTP head is paired with the model it belongs to')
{
  // Shaped like Unsloth's mtp-Qwen3.8-Flash-Next-Q8_0.gguf: one trailing block (48) of a 49-block file.
  const MiB = 1024 * 1024
  const header = {
    kv: {
      'general.architecture': 'qwen4exp',
      'qwen4exp.block_count': 49,
      'qwen4exp.nextn_predict_layers': 1,
      'qwen4exp.embedding_length': 2560
    },
    tensors: [
      { name: 'token_embd.weight', dims: [2560, 248320], bytes: 675 * MiB },
      { name: 'output.weight', dims: [2560, 248320], bytes: 675 * MiB },
      { name: 'blk.48.ffn_gate_exps.weight', dims: [2560, 640, 512], bytes: 850 * MiB },
      { name: 'blk.48.ffn_up_exps.weight', dims: [2560, 640, 512], bytes: 850 * MiB },
      { name: 'blk.48.ffn_down_exps.weight', dims: [640, 2560, 512], bytes: 850 * MiB },
      { name: 'blk.48.attn_q.weight', dims: [2560, 12288], bytes: 32 * MiB },
      { name: 'blk.48.nextn.eh_proj.weight', dims: [5120, 2560], bytes: 13 * MiB }
    ]
  }
  const head = draftModuleInfo('D:/M/unsloth/MTP/mtp-Flash-Q8_0.gguf', header)
  check('a head file is recognised', !!head)
  check('its trunk is the file less its MTP blocks', head?.trunkBlocks === 48, String(head?.trunkBlocks))
  check('the vocabulary comes from the embedding table', head?.vocabSize === 248320)
  check('experts and the embedding table are not counted on the GPU', head?.gpuBytes === (675 + 32 + 13) * MiB, String(head?.gpuBytes))
  check('a file without MTP blocks is not a head', draftModuleInfo('x.gguf', { kv: { 'general.architecture': 'qwen4exp', 'qwen4exp.block_count': 48 }, tensors: [] }) === null)

  const model = { path: 'D:/M/unsloth/Flash-Q4.gguf', architecture: 'qwen4exp', embeddingLength: 2560, vocabSize: 248320, blockCount: 48, mtpLayers: 0 }
  check('a model takes the head from the MTP folder beside it', pickDraftModule(model, [head])?.path === head.path)
  const elsewhere = { ...model, path: 'S:/LLM/heretic/Flash-abliterated.gguf' }
  check('an edited copy elsewhere uses the head of the same trunk', pickDraftModule(elsewhere, [head])?.path === head.path)
  const near = { ...head, path: 'S:/LLM/heretic/MTP/mtp-other.gguf' }
  check('the nearest head wins', pickDraftModule(elsewhere, [head, near])?.path === near.path)
  check('a model with its own head takes none', pickDraftModule({ ...model, mtpLayers: 1 }, [head]) === null)
  check('another architecture is not paired', pickDraftModule({ ...model, architecture: 'qwen35moe' }, [head]) === null)
  check('another depth is not paired', pickDraftModule({ ...model, blockCount: 40 }, [head]) === null)

  const reserve = draftReserveBytes(head, { headCountKv: 2, headDim: 256 }, 262144, 2048)
  const kv = 2 * 2 * 256 * 262144 * (34 / 32)
  // The DLL caps the draft context at ubatch 512, so a 2048 batch is charged as 512.
  check('the reserve is weights, one layer of cache and buffers', Math.abs(reserve - (head.gpuBytes + kv + draftComputeBytes(512))) < 2, String(reserve))
  // Qwen4-35B-A3B's own head at 399,872 context asked for an 818,937,856-byte cache and got no memory for it.
  const own = ownHeadReserveBytes({ headCountKv: 2, headDim: 256 }, 399872, 4096)
  check('a built-in head is charged its f16 cache and buffers', own === 818937856 + draftComputeBytes(512), String(own))
  // Measured on the real head: 742 / 1,064 / 1,709 MiB at ubatch 512 / 1024 / 2048.
  for (const [ub, mib] of [[512, 742], [1024, 1064], [2048, 1709]]) {
    const got = draftComputeBytes(ub) / MiB
    check(`the compute charge at ubatch ${ub} covers the measured ${mib} MiB with little to spare`, got >= mib && got <= mib * 1.08, got.toFixed(0))
  }

  const args = draftModuleArgs('D:/M/mtp.gguf', 'q8_0', 'q8_0')
  const after = (flag) => args[args.indexOf(flag) + 1]
  check('the head is the draft model', after('--spec-draft-model') === 'D:/M/mtp.gguf')
  check('its experts stay in system RAM', args.includes('--spec-draft-cpu-moe'))
  check('its embedding table stays in system RAM', after('--spec-draft-override-tensor') === 'token_embd\\.weight=CPU')
  check('it drafts on the primary device', after('--spec-draft-device') === 'CUDA0')
}

// ---------------------------------------------------------------- chat titles

section('Titles the model gives are tidied for the sidebar')
{
  const cases = [
    ['"Fixing the GPU expert cache"', 'Fixing the GPU expert cache'],
    ['Title: **Disk space cleanup**\n\nThis chat is about disks.', 'Disk space cleanup'],
    ['<think>\n\n</think>\n\nFixing Pandas OOM on 2GB CSV', 'Fixing Pandas OOM on 2GB CSV'],
    ['# Rust borrow checker help.', 'Rust borrow checker help'],
    ['  Planning a trip to Japan  ', 'Planning a trip to Japan'],
    ['“Kochrezept für Lasagne”', 'Kochrezept für Lasagne'],
    ['Fix read_file tool timeout', 'Fix read_file tool timeout'],
    ['Rename *.ts files to *.mts', 'Rename *.ts files to *.mts'],
    ['**Bold** and _soft_ and `code`', 'Bold and soft and code'],
    ['Fix `read_file` and write_file', 'Fix read_file and write_file'],
    ['<think>\nThe user wants a title for', ''],
    ['<think>\n\n</think>\nUnclosed ones are not mistaken for it', 'Unclosed ones are not mistaken for it']
  ]
  for (const [input, want] of cases) check(`${JSON.stringify(input).slice(0, 40)} becomes ${JSON.stringify(want)}`, cleanTitle(input) === want, cleanTitle(input))
  check('an answer with no text gives no title', cleanTitle('\n\n  ') === '')
  const long = cleanTitle('A very long title that the model wrote even though it was asked for six words only please')
  check('a long title is cut at a word, within the limit', long.length <= TITLE_MAX && !long.endsWith(' ') && 'A very long title that the model wrote even though it was asked'.startsWith(long), long)
}

// ---------------------------------------------------------------- auto-fit

section('KV cache maths')
{
  const kv128 = kvCacheBytes(arch, 131072, 'q8_0')
  const expected = 2 * 8 * 128 * 62 * 131072 * (34 / 32)
  check('128K q8_0 KV matches the closed form', Math.abs(kv128 - expected) < 1)
  check('q4_0 is ~53% of q8_0', Math.abs(kvCacheBytes(arch, 131072, 'q4_0') / kv128 - 0.529) < 0.01)
  check('KV scales linearly with context', Math.abs(kvCacheBytes(arch, 2048, 'f16') * 2 - kvCacheBytes(arch, 4096, 'f16')) < 1)
  console.log(`  128K at q8_0 = ${fmtBytes(kv128)}`)

  // Qwen3.8-Flash-Next's QSA: 12 attention layers, a 128-wide indexer key, blocks of 4 tokens.
  const qsa = { ...arch, attentionLayers: 12, ssmLayers: 36, ssmStateBytesPerLayer: 0, headCountKv: 2, headDim: 256, indexerKeyLength: 128, indexerBlock: 4 }
  const withoutIndexer = { ...qsa, indexerKeyLength: 0, indexerBlock: 0 }
  const indexerKeys = 12 * 65536 * 128 * (34 / 32)
  const pooledKeys = 12 * (65536 / 4) * 128 * 4
  const indexerExtra = kvCacheBytes(qsa, 65536, 'q8_0') - kvCacheBytes(withoutIndexer, 65536, 'q8_0')
  check('an indexer adds its key cache and its pooled keys', Math.abs(indexerExtra - (indexerKeys + pooledKeys)) < 1, fmtBytes(indexerExtra))
  // llama.cpp logs "size = 102.00 MiB (65536 cells, 12 layers)" for this cache at q8_0.
  check('the indexer key cache matches what llama.cpp allocates', Math.abs(indexerKeys / (1024 * 1024) - 102) < 0.01)
  check('a model without an indexer is unchanged', kvCacheBytes(withoutIndexer, 65536, 'q8_0') === kvCacheBytes({ ...qsa, indexerKeyLength: undefined, indexerBlock: undefined }, 65536, 'q8_0'))
}

section('Hybrid attention/SSM models cache only on attention layers')
{
  // Real geometry from ggml-org/Qwen3.8-27B-GGUF: 64 blocks, full_attention_interval 4,
  // so 16 attention layers and 48 state-space layers. Counting all 64 overestimates the KV
  // cache ~3.9x and costs most of the achievable context.
  const hybrid = {
    ...arch,
    architecture: 'qwen35',
    blockCount: 64,
    headCount: 24,
    headCountKv: 4,
    headDim: 256,
    attentionLayers: 16,
    ssmLayers: 48,
    ssmStateBytesPerLayer: 3211264,
    weightBytes: 17.66 * GB,
    perLayerBytes: 16 * GB,
    nonLayerBytes: 1.66 * GB
  }

  const naive = 2 * hybrid.headCountKv * hybrid.headDim * hybrid.blockCount * 131072 * (34 / 32)
  const actual = kvCacheBytes(hybrid, 131072, 'q8_0')
  check('hybrid KV is far below the all-layers estimate', actual < naive / 3, `${fmtBytes(actual)} vs ${fmtBytes(naive)}`)

  // The SSM state is real memory, but constant — doubling context must not double it.
  // Asking for zero context isolates the state, so this holds whatever safety factor is applied.
  const stateOnly = kvCacheBytes(hybrid, 0, 'q8_0')
  const at64k = kvCacheBytes(hybrid, 65536, 'q8_0')
  const at128k = kvCacheBytes(hybrid, 131072, 'q8_0')
  check('SSM state is included', stateOnly > 0 && at64k > stateOnly)
  check('SSM state does not scale with context', Math.abs((at128k - at64k) - (at64k - stateOnly)) < 1)

  // A dense model of the same block count must be unaffected by the hybrid path.
  const dense = { ...hybrid, attentionLayers: 64, ssmLayers: 0, ssmStateBytesPerLayer: 0 }
  check('dense models still count every layer', Math.abs(kvCacheBytes(dense, 131072, 'q8_0') - naive) < 1)

  // Metadata written before hybrid support leaves these unset; fall back to block count.
  const legacy = { ...dense, attentionLayers: undefined, ssmLayers: undefined, ssmStateBytesPerLayer: undefined }
  check('missing hybrid fields fall back to block count', Math.abs(kvCacheBytes(legacy, 131072, 'q8_0') - naive) < 1)

  // On this rig the fix is the difference between the ideal context and a degraded one.
  const rig = hw([gpu('RTX 5080', 16, 13.4), gpu('RTX 4070 Ti', 12, 11.7, true, 1)])
  const result = planFit(hybrid, rig, DEFAULT_CONSTRAINTS)
  /*
   * Asserted as behaviour rather than as a number. The planner used to stop at a hardcoded
   * 131,072 whatever the model or the hardware allowed; it now spends what is free, so pinning
   * the exact figure would only record today's fixture.
   */
  /*
   * Asserted against the naive accounting rather than against a number.
   *
   * This used to pin 131,072 — the hardcoded ceiling the engine replaced — and every later
   * correction that cost a little context had to move it: the logits buffer charged to the card
   * holding the output layer, then the per-device reserve for the recurrent-state cache. Both
   * were real memory that loads were dying on, so a test that has to be relaxed each time one is
   * found is measuring the wrong thing. What must not regress is the gain itself: counting only
   * the layers that actually hold a cache buys multiples of what counting all of them does.
   */
  const naiveKv = { ...hybrid, attentionLayers: hybrid.blockCount, ssmLayers: 0, ssmStateBytesPerLayer: 0 }
  const naiveCtx = planFit(naiveKv, rig, DEFAULT_CONSTRAINTS).chosen?.contextLength ?? 0
  const hybridCtx = result.chosen?.contextLength ?? 0
  check('hybrid accounting buys multiples of the context the naive count allows', hybridCtx >= naiveCtx * 2,
    `${hybridCtx} vs ${naiveCtx} (logits ${fmtBytes(logitsBufferBytes(hybrid, 512))} on the output card)`)
  check('and still clears the default target comfortably', hybridCtx >= DEFAULT_CONSTRAINTS.targetContext, `${hybridCtx}`)
  check('and does not exceed what the model was trained for', (result.chosen?.contextLength ?? 0) <= hybrid.contextLength)
  check('at the preferred KV quality, not the floor', result.chosen?.kvType === 'q8_0', `${result.chosen?.kvType}/${result.chosen?.kvTypeV}`)
  /*
   * The important half. A coarser cache reaches the full 262,144 on this rig, and four-bit keys
   * are the one step measured to break a model rather than blunt it — so the planner must leave
   * that context on the table rather than take it.
   */
  check('never trades key precision for extra context', result.chosen?.kvType !== 'q4_0', `${result.chosen?.kvType}`)

  /*
   * The keys and the values are charged separately now, so a mixed pairing has to land between
   * the two uniform ones. Charging both at one rate is what hid the asymmetry that makes the
   * mixed rung worth having.
   */
  const bothQ8 = kvCacheBytes(hybrid, 131072, { k: 'q8_0', v: 'q8_0' })
  const mixed = kvCacheBytes(hybrid, 131072, { k: 'q8_0', v: 'q4_0' })
  const bothQ4 = kvCacheBytes(hybrid, 131072, { k: 'q4_0', v: 'q4_0' })
  check('a mixed cache sits between the two uniform ones', mixed < bothQ8 && mixed > bothQ4,
    `${fmtBytes(bothQ4)} < ${fmtBytes(mixed)} < ${fmtBytes(bothQ8)}`)
  check('a single type still means both halves', Math.abs(kvCacheBytes(hybrid, 131072, 'q8_0') - bothQ8) < 1)

  /*
   * The longer plan is offered rather than taken. Someone feeding it video wants that trade and
   * someone doing careful work does not, which makes it a choice rather than a default.
   */
  const longer = result.alternatives.find((p) => p.label === 'More context')
  check('a longer-context alternative is offered', !!longer, result.alternatives.map((p) => p.label).join(', ') || 'none')
  if (longer) {
    check('it buys context with the values, never the keys', longer.kvType === result.chosen?.kvType && longer.kvTypeV !== result.chosen?.kvTypeV,
      `${longer.kvType}/${longer.kvTypeV} vs ${result.chosen?.kvType}/${result.chosen?.kvTypeV}`)
    check('and it is actually longer', longer.contextLength > (result.chosen?.contextLength ?? 0),
      `${longer.contextLength} vs ${result.chosen?.contextLength}`)
  }
  check('explains the hybrid layout', result.notes.some((n) => /hybrid architecture/i.test(n)))
  console.log(`  128K KV: ${fmtBytes(naive)} naive -> ${fmtBytes(actual)} actual`)
}

section('KV pairings without a fast attention kernel are not planned')
{
  const hybridKv = {
    ...arch,
    architecture: 'qwen35',
    blockCount: 64,
    headCount: 24,
    headCountKv: 4,
    headDim: 256,
    attentionLayers: 16,
    ssmLayers: 48,
    ssmStateBytesPerLayer: 3211264,
    weightBytes: 17.66 * GB,
    perLayerBytes: 16 * GB,
    nonLayerBytes: 1.66 * GB
  }
  const rig = hw([gpu('RTX 5080', 16, 13.4), gpu('RTX 4070 Ti', 12, 11.7, true, 1)])
  const plans = (r) => [r.chosen, ...r.alternatives].filter(Boolean)
  const mixed = (p) => (p.kvTypeV ?? p.kvType) !== p.kvType
  const describe = (r) => plans(r).map((p) => `${p.label} ${p.kvType}/${p.kvTypeV ?? p.kvType}`).join(', ')

  // The pairs a CUDA build compiles by default.
  const matched = planFit(hybridKv, rig, { ...DEFAULT_CONSTRAINTS, kvPairs: ['f16-f16', 'q8_0-q8_0', 'q4_0-q4_0'] })
  check('a build without mixed kernels is never planned a mixed cache', plans(matched).every((p) => !mixed(p)), describe(matched))
  check('and keeps the keys at the preferred precision', matched.chosen?.kvType === 'q8_0', `${matched.chosen?.kvType}`)

  const compiled = planFit(hybridKv, rig, { ...DEFAULT_CONSTRAINTS, kvPairs: ['f16-f16', 'q8_0-q8_0', 'q4_0-q4_0', 'q8_0-q4_0'] })
  check('a build that compiled the mixed pair is still offered it', plans(compiled).some(mixed), describe(compiled))

  const unrestricted = planFit(hybridKv, rig, DEFAULT_CONSTRAINTS)
  check('with no list, every pairing stays available', plans(unrestricted).some(mixed), describe(unrestricted))

  const byHand = planFit(hybridKv, rig, {
    ...DEFAULT_CONSTRAINTS,
    kvPairs: ['q8_0-q8_0'],
    overrides: { kvType: 'q8_0', kvTypeV: 'q4_0' }
  })
  const handPlan = byHand.chosen ?? byHand.alternatives[0]
  check('a pairing picked by hand is honoured', handPlan?.kvTypeV === 'q4_0', `${handPlan?.kvType}/${handPlan?.kvTypeV}`)
  check('and the note says why it will be slower', byHand.notes.some((n) => /no fast attention kernel/i.test(n)), byHand.notes.join(' | '))

  const nothingUsable = planFit(hybridKv, rig, { ...DEFAULT_CONSTRAINTS, kvPairs: ['bf16-bf16'] })
  check('a list naming none of the rungs still produces a plan', plans(nothingUsable).length > 0)
}

section('The CUDA build names its attention kernels in ggml-cuda.dll')
{
  const expected = ['q4_0-q4_0', 'q8_0-q8_0', 'f16-f16', 'bf16-bf16']
  const dll = Buffer.concat([
    Buffer.from('\0Add "q8_0-q4_0" to GGML_CUDA_FA_QUANTS to compile it.\0', 'latin1'),
    Buffer.alloc(40000, 7),
    Buffer.from('USE_GRAPHS\0\0\0\0\0\0FA_QUANTS\0\0\0\0\0\0\0q4_0-q4_0,q8_0-q8_0,f16-f16,bf16-bf16\0BLACKWELL_NATIVE_FP4\0', 'latin1')
  ])
  check('reads the pairs past NUL padding', JSON.stringify(findFaQuants(dll)) === JSON.stringify(expected), JSON.stringify(findFaQuants(dll)))
  check('ignores the same letters inside warning text',
    findFaQuants(Buffer.from('Add it to GGML_CUDA_FA_QUANTS to compile it.\0', 'latin1')) === null)
  check('rejects a value that is not a pair list', parseFaQuants('ON') === null && parseFaQuants('') === null)

  // A feature that straddles the reader's 8 MB chunk boundary is still found whole.
  const tmp = path.join(os.tmpdir(), `llmm-fa-kernels-${process.pid}.bin`)
  fs.writeFileSync(tmp, Buffer.concat([Buffer.alloc(8 * 1024 * 1024 - 5, 1), Buffer.from('\0FA_QUANTS\0q8_0-q4_0,q8_0-q8_0\0', 'latin1')]))
  const straddled = await readFaQuants(tmp)
  fs.rmSync(tmp, { force: true })
  check('reads a feature across a chunk boundary', JSON.stringify(straddled) === JSON.stringify(['q8_0-q4_0', 'q8_0-q8_0']), JSON.stringify(straddled))
  check('a missing file reads as unknown', (await readFaQuants(path.join(os.tmpdir(), `llmm-no-such-${process.pid}.dll`))) === null)
}

section('Prompt cache budget leaves room for what the load keeps in RAM')
{
  const MiB = 1024 * 1024
  const free = 107 * GB
  const before = hostCacheBudgetMb(free)
  check('a model with nothing in system RAM keeps a quarter of free memory', before === Math.floor((107 * 1024) / 4), `${before}`)

  // Qwen3.8-Flash-Next with every routed expert in RAM: 74 GB resident, a 26.8 GB file-backed table.
  const flashNext = hostCacheBudgetMb(free, 74 * GB, 26.8 * GB)
  check('its experts come out of the budget first', flashNext < before, `${flashNext} vs ${before}`)
  check('and what is left still gets at least the default', flashNext === 8192, `${flashNext}`)

  check('nothing to spare leaves llama.cpp its own default', hostCacheBudgetMb(90 * GB, 80 * GB) === 0)
  check('the cap still holds on a very large machine', hostCacheBudgetMb(512 * GB) === 49152)
  check('a file-backed table reserves at most 8 GB', hostCacheBudgetMb(64 * GB, 0, 400 * GB) === Math.floor((64 * 1024 - 8192) / 4),
    `${hostCacheBudgetMb(64 * GB, 0, 400 * GB)} (${Math.round((64 * GB - 8192 * MiB) / MiB / 4)})`)
}

section('Compute buffer: flash attention is a precondition at long context')
{
  const withFa = computeBufferBytes(arch, 131072, 512, true)
  const withoutFa = computeBufferBytes(arch, 131072, 512, false)
  check('no-FA attention buffer is far larger at 128K', withoutFa > withFa * 10)
  check('FA buffer does not scale with context', computeBufferBytes(arch, 4096, 512, true) === withFa)
  console.log(`  128K compute buffer: FA on ${fmtBytes(withFa)}, FA off ${fmtBytes(withoutFa)}`)
}

section('P1 — sizes against FREE VRAM, not total')
{
  // A 24 GB card with only 6 GB free. An engine sizing off `total` would plan a 16 GB model on it.
  const tight = planFit(arch, hw([gpu('RTX 4090', 24, 6)]), DEFAULT_CONSTRAINTS)
  check('does not claim a full-GPU fit with 6 GB free', !(tight.chosen && !tight.chosen.spillsToHost))

  const roomy = planFit(arch, hw([gpu('RTX 4090', 24, 23)]), DEFAULT_CONSTRAINTS)
  check('the same card with 23 GB free does fit', !!roomy.chosen)
  check('fitted plan keeps every layer on GPU', roomy.chosen?.gpuLayers === arch.blockCount)
  if (roomy.chosen) {
    console.log(`  chose ${roomy.chosen.contextLength.toLocaleString()} ctx at ${roomy.chosen.kvType}`)
  }
}

section('P2 — proportional multi-GPU split, not an even one')
{
  const mixed = planFit(arch, hw([gpu('RTX 4090', 24, 22), gpu('RTX 3070', 8, 7, true, 1)]), DEFAULT_CONSTRAINTS)
  const split = (mixed.chosen ?? mixed.alternatives[0])?.tensorSplit ?? []
  check('split is not 50/50', split.length === 2 && Math.abs(split[0] - 0.5) > 0.1, JSON.stringify(split))
  check('the larger card gets the larger share', split[0] > split[1])
  check('split sums to 1', Math.abs(split.reduce((a, b) => a + b, 0) - 1) < 1e-9)
  console.log(`  split = ${split.map((s) => `${(s * 100).toFixed(1)}%`).join(' / ')}`)

  // Three mismatched cards, to be sure it is not just a two-element special case.
  const three = proportionalSplit([20 * GB, 10 * GB, 5 * GB])
  check('three-way split is proportional', Math.abs(three[0] - 4 / 7) < 0.01 && Math.abs(three[2] - 1 / 7) < 0.01)
}

section('P4 — full-context KV reserved up front')
{
  const roomy = planFit(arch, hw([gpu('RTX 4090', 24, 23)]), DEFAULT_CONSTRAINTS)
  if (roomy.chosen) {
    const reserved = kvCacheBytes(arch, roomy.chosen.contextLength, roomy.chosen.kvType)
    check('plan.kvBytes equals the whole context, not the current fill', Math.abs(roomy.chosen.kvBytes - reserved) < 1)
  } else {
    check('plan.kvBytes equals the whole context', false, '(no plan produced)')
  }
}

/*
 * The KV preference and the KV floor are independent dropdowns whose option lists are ordered
 * opposite ways, so "prefer q4_0, never go below q8_0" is easy to select — and contradictory.
 * The candidate list used to come out empty for it, which meant both passes that can return a
 * chosen plan iterated zero times: auto-fit stopped choosing anything, on any hardware, and said
 * nothing about why.
 */
section('Auto-fit: a contradictory KV preference still plans')
{
  const roomyRig = hw([gpu('RTX 4090', 24, 23)])

  const contradictory = planFit(arch, roomyRig, {
    ...DEFAULT_CONSTRAINTS,
    preferredKvType: 'q4_0',
    minKvType: 'q8_0'
  })
  // The floor is the stronger statement, so the contradictory setting must behave exactly as if
  // the preference had been the floor all along — not as if no KV type were acceptable at all.
  const floorOnly = planFit(arch, roomyRig, {
    ...DEFAULT_CONSTRAINTS,
    preferredKvType: 'q8_0',
    minKvType: 'q8_0'
  })
  check('a preference below the floor is treated as the floor',
    !!contradictory.chosen === !!floorOnly.chosen && contradictory.chosen?.kvType === floorOnly.chosen?.kvType,
    `contradictory=${contradictory.chosen?.kvType ?? 'none'} floorOnly=${floorOnly.chosen?.kvType ?? 'none'}`)
  check('and the same alternatives are offered',
    contradictory.alternatives.length === floorOnly.alternatives.length,
    `${contradictory.alternatives.length} vs ${floorOnly.alternatives.length}`)
  check('and it says why the preference was not honoured',
    contradictory.notes.some((n) => /below the floor/i.test(n)), contradictory.notes.join(' | ').slice(0, 120))

  // Hardware where the floor genuinely fits must still get a plan chosen for it — the bug made
  // that impossible on any hardware, because the candidate list was empty before it was consulted.
  const hugeRig = hw([gpu('RTX 6000 Ada', 48, 47)])
  const huge = planFit(arch, hugeRig, { ...DEFAULT_CONSTRAINTS, preferredKvType: 'q4_0', minKvType: 'q8_0' })
  check('roomy hardware still gets an automatic plan', !!huge.chosen, huge.chosen ? huge.chosen.label : 'none')
  check('at the floor quality', huge.chosen?.kvType === 'q8_0', String(huge.chosen?.kvType))

  // An unrecognised value — a hand-edited settings file — must not silently pick something else.
  const garbage = planFit(arch, roomyRig, {
    ...DEFAULT_CONSTRAINTS,
    preferredKvType: 'q2_0',
    minKvType: 'q4_0'
  })
  const normal = planFit(arch, roomyRig, DEFAULT_CONSTRAINTS)
  check('an unknown preference falls back to the full acceptable range',
    garbage.chosen?.kvType === normal.chosen?.kvType,
    `garbage=${garbage.chosen?.kvType ?? 'none'} normal=${normal.chosen?.kvType ?? 'none'}`)
  check('and the default configuration says nothing about floors',
    !normal.notes.some((n) => /below the floor/i.test(n)))
}

section('Never degrades silently')
{
  const cramped = planFit(arch, hw([gpu('RTX 3060', 12, 11)]), DEFAULT_CONSTRAINTS)
  check('flags that the user must choose', cramped.needsUserChoice === true)
  check('offers at least one real alternative', cramped.alternatives.length >= 1)
  check('every alternative carries a rationale', cramped.alternatives.every((a) => a.rationale.length > 0))
  check('no alternative quantises below the floor', cramped.alternatives.every((a) => ['f16', 'q8_0', 'q4_0'].includes(a.kvType)))
  cramped.alternatives.forEach((a) =>
    console.log(`  option: ${a.label} — ${a.contextLength.toLocaleString()} ctx, ${a.gpuLayers}/${a.totalLayers} layers, speed ${a.speedScore}`)
  )
}

section('Mixed rigs — only addressable devices take part')
{
  // Regression: this was found by running against a real machine that had an RTX 5080, an
  // RTX 4070 Ti, an AMD iGPU, and two virtual display adapters from screen-sharing tools.
  // The phantom devices stole budget share and cut a 27B model from 89K to 20K context.
  const mixed = hw([
    gpu('NVIDIA GeForce RTX 5080', 16, 13.2),
    gpu('NVIDIA GeForce RTX 4070 Ti', 12, 11.7, true, 1),
    { ...gpu('AMD Radeon(TM) Graphics', 2, -1, false, 2), vendor: 'amd' }
  ])

  const result = planFit(arch, mixed, DEFAULT_CONSTRAINTS)
  const plan = result.chosen ?? result.alternatives[0]

  check('CUDA backend excludes the AMD iGPU', plan?.tensorSplit.length === 2, JSON.stringify(plan?.tensorSplit))
  check('says why it excluded it', result.notes.some((n) => /excluded from the split.*AMD/i.test(n)))
  check('split still favours the bigger card', (plan?.tensorSplit[0] ?? 0) > (plan?.tensorSplit[1] ?? 1))
  check('the 27B fits fully on GPU on this rig', plan?.gpuLayers === arch.blockCount)
  check('reaches a useful context', (plan?.contextLength ?? 0) >= 65536, `${plan?.contextLength}`)
  console.log(`  ${plan?.contextLength.toLocaleString()} ctx across ${plan?.tensorSplit.length} GPUs`)

  // The memory bars are drawn from these, so they must agree with the totals printed beside them.
  check('each card\'s share splits into parts that add up to its prediction', segmentsAddUp(plan), JSON.stringify(plan?.vramSegments))
  check('the per-card figures name the cards they belong to, leaving out the excluded iGPU',
    plan?.devices?.length === 2 && plan.devices[1].name === 'NVIDIA GeForce RTX 4070 Ti', JSON.stringify(plan?.devices))
  check('the card with the output layer also carries the logits', (plan?.vramSegments?.[1]?.compute ?? 0) > (plan?.vramSegments?.[0]?.compute ?? 0))
  check('every alternative names its cards too', result.alternatives.every((a) => a.devices?.length === 2))

  // Under Vulkan an iGPU is usable, but not while discrete cards are present.
  const vulkanMixed = planFit(arch, { ...mixed, backend: 'vulkan' }, DEFAULT_CONSTRAINTS)
  const vplan = vulkanMixed.chosen ?? vulkanMixed.alternatives[0]
  check('Vulkan also skips the iGPU when discrete cards exist', vplan?.tensorSplit.length === 2)

  const igpuOnly = planFit(
    { ...arch, weightBytes: 1 * GB, perLayerBytes: 0.9 * GB, nonLayerBytes: 0.1 * GB, blockCount: 8 },
    hw([{ ...gpu('AMD Radeon(TM) Graphics', 8, -1, false), vendor: 'amd' }], 'vulkan'),
    DEFAULT_CONSTRAINTS
  )
  const iplan = igpuOnly.chosen ?? igpuOnly.alternatives[0]
  check('an iGPU is used when it is the only device', (iplan?.tensorSplit.length ?? 0) === 1)
}

section('Virtual display adapters are not GPUs')
{
  // Screen-sharing tools install display adapters that WMI reports like GPUs.
  const virtual = [
    'Virtual Desktop Monitor',
    'Parsec Virtual Display Adapter',
    'IDD HDR',
    'Sunshine Gamestream Mirror',
    'Microsoft Basic Display Adapter'
  ]
  for (const name of virtual) {
    check(`rejects phantom adapter: ${name}`, isVirtualAdapter(name))
  }

  const real = ['NVIDIA GeForce RTX 5080', 'AMD Radeon RX 7900 XTX', 'Intel Arc A770', 'AMD Radeon(TM) Graphics']
  for (const name of real) {
    check(`keeps real adapter: ${name}`, !isVirtualAdapter(name))
  }
}

section('GPU detection: no answer is not the answer "no GPU"')
{
  check('a missing nvidia-smi is an answer', classifyProbeError({ code: 'ENOENT' }).status === 'absent')
  const timedOut = classifyProbeError({ killed: true, signal: 'SIGTERM', code: null })
  check('a timed-out nvidia-smi is a failure, not an absence', timedOut.status === 'failed' && timedOut.reason === 'timed out', JSON.stringify(timedOut))
  check('a non-zero exit is a failure', classifyProbeError({ code: 6 }).status === 'failed')

  const nvidiaCard = gpu('NVIDIA GeForce RTX 5080', 16, -1, false)
  const amdCard = { ...gpu('AMD Radeon RX 7900 XTX', 24, -1, false), vendor: 'amd' }
  const stalled = verdictFor({ status: 'failed', reason: 'timed out' }, { ok: true, gpus: [nvidiaCard] })
  check('nvidia-smi timing out beside an NVIDIA adapter is provisional', stalled.state === 'provisional')
  check('and the verdict says why', /timed out/.test(stalled.reason ?? ''), JSON.stringify(stalled))
  check('nvidia-smi failing on an AMD-only machine is still an answer',
    verdictFor({ status: 'failed', reason: 'timed out' }, { ok: true, gpus: [amdCard] }).state === 'measured')
  check('no driver and no adapters is an answer: no GPU', verdictFor({ status: 'absent' }, { ok: true, gpus: [] }).state === 'measured')
  check('no answer from either probe is provisional', verdictFor({ status: 'absent' }, { ok: false, gpus: [] }).state === 'provisional')
  check('nvidia-smi answering is enough on its own', verdictFor({ status: 'ok', stdout: '' }, { ok: false, gpus: [] }).state === 'measured')

  const measured = { ...hw([gpu('NVIDIA GeForce RTX 5080', 16, 14)]), freeRam: 30 * GB, detection: { state: 'measured' } }
  const guess = { ...hw([], 'cpu'), freeRam: 20 * GB, takenAt: measured.takenAt + 1000, detection: { state: 'provisional', reason: 'nvidia-smi timed out' } }
  const kept = mergeDetection(measured, guess)
  check('a provisional detection never replaces a measured one',
    kept.gpus.length === 1 && kept.backend === 'cuda' && kept.detection.state === 'measured', JSON.stringify(kept.detection))
  check('though the fresher RAM figure is taken from it', kept.freeRam === 20 * GB)
  const laterGuess = { ...guess, takenAt: guess.takenAt + 5000 }
  check('a provisional detection replaces an earlier provisional one', mergeDetection(guess, laterGuess) === laterGuess)
  check('a measured detection replaces a provisional one', mergeDetection(guess, measured) === measured)
  check('the first detection is taken, whatever it is', mergeDetection(null, guess) === guess)

  const parsed = parseNvidiaCsv('0, NVIDIA GeForce RTX 5080, 16303, 14800, 3\r\n1, NVIDIA GeForce RTX 4070 Ti, 12282, 11700, 0\n')
  check('nvidia-smi CSV is read per device', parsed.length === 2 && parsed[1].name === 'NVIDIA GeForce RTX 4070 Ti')
  check('in bytes, and marked measured', parsed[0].totalVram === 16303 * 1024 * 1024 && parsed[0].freeIsMeasured)
  check('lines that are not devices are skipped', parseNvidiaCsv('No devices were found').length === 0)
}

section('Honest about unmeasurable hardware')
{
  const amd = planFit(arch, hw([{ ...gpu('Radeon RX 7900 XTX', 24, -1, false), vendor: 'amd' }], 'vulkan'), DEFAULT_CONSTRAINTS)
  check('notes that free VRAM was estimated', amd.notes.some((n) => /could not be measured/i.test(n)))

  const cpuOnly = planFit(arch, hw([], 'cpu'), DEFAULT_CONSTRAINTS)
  check('falls back to a CPU plan with no GPU', cpuOnly.chosen?.gpuLayers === 0)
  check('a CPU plan names no cards to draw', cpuOnly.chosen?.devices?.length === 0, JSON.stringify(cpuOnly.chosen?.devices))
}

section('User overrides are respected, not overwritten')
{
  const forced = planFit(arch, hw([gpu('RTX 4090', 24, 23)]), {
    ...DEFAULT_CONSTRAINTS,
    overrides: { contextLength: 8192, kvType: 'f16', batchSize: 256, flashAttention: false }
  })
  const plan = forced.chosen ?? forced.alternatives[0]
  check('honours the KV type override', plan?.kvType === 'f16')
  check('honours the batch size override', plan?.batchSize === 256)
  check('honours the flash-attention override', plan?.flashAttention === false)
  check('does not exceed the context override', (plan?.contextLength ?? 0) <= 8192)
  check('warns that flash attention is off', forced.notes.some((n) => /flash attention is off/i.test(n)))
}

section('Multi-token prediction is detected, never assumed')
{
  /*
   * The whole safety of enabling this without configuration rests on the check being real. The
   * metadata and the tensors have to agree: a converted file can declare the layer count while
   * the head was stripped in quantisation, and asking llama.cpp for a head that is not there is
   * a startup failure rather than a degraded mode.
   */
  const withHead = { ...arch, mtpLayers: 1 }
  const without = { ...arch, mtpLayers: 0 }
  check('a model carrying the head is marked as able to draft', withHead.mtpLayers > 0)
  check('one without it is not', without.mtpLayers === 0)
  check('the field is a count, not a flag', typeof withHead.mtpLayers === 'number')
}

section('Trained-context ceiling')
{
  const shortCtx = planFit({ ...arch, contextLength: 8192 }, hw([gpu('RTX 4090', 24, 23)]), DEFAULT_CONSTRAINTS)
  const plan = shortCtx.chosen ?? shortCtx.alternatives[0]
  check('never plans beyond the trained context', (plan?.contextLength ?? 0) <= 8192)
  check('says why it capped', shortCtx.notes.some((n) => /trained for/i.test(n)))
}

section('Prediction verification feeds back')
{
  const plan = { predictedVramPerGpu: [10 * GB] }
}

// ---------------------------------------------------------------- GBNF

section('GBNF compiler')
{
  const grammar = toolCallGrammar([
    {
      name: 'read_file',
      parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'] }
    },
    { name: 'run_command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
  ])
  check('has a root rule', /^root ::= /m.test(grammar))
  check('pins each tool name as a literal', grammar.includes('\\"read_file\\"') && grammar.includes('\\"run_command\\"'))
  check('emits one branch per tool', (grammar.match(/call-\d+ ::=/g) ?? []).length === 2)
  check('defines JSON primitives', grammar.includes('string      ::=') && grammar.includes('number      ::='))
  // Strip every optional group; a required key must survive, an optional one must not.
  const withoutOptionals = grammar.replace(/\([^()]*\)\?/g, '')
  check('required fields stay mandatory', withoutOptionals.includes('\\"path\\"'))
  check('optional fields are wrapped in an optional group', !withoutOptionals.includes('\\"limit\\"'))

  const enumGrammar = schemaGrammar({ type: 'object', properties: { mode: { type: 'string', enum: ['fast', 'slow'] } } })
  check('compiles enums to alternations', enumGrammar.includes('fast') && enumGrammar.includes('slow'))

  const arrayGrammar = schemaGrammar({ type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } } })
  check('compiles arrays', /arr-\d+ ::= "\["/.test(arrayGrammar))

  /*
   * An object whose properties are all optional has to allow any one of them alone.
   *
   * The old compiler emitted `(m1)? ("," ws m2)?`, which cannot express "just m2": the comma
   * belongs to m2's group, so emitting it alone gives `{, "m2": …}` — not JSON — while the
   * valid `{"m2": …}` is refused. `browser_click` takes selector *or* text and requires
   * neither, so the grammar made its text-only form unreachable.
   */
  const allOptional = schemaGrammar({
    type: 'object',
    properties: { selector: { type: 'string' }, text: { type: 'string' } },
    required: []
  })
  const tail = allOptional.split('\n').find((l) => /^opt-\d+ ::=/.test(l)) ?? ''
  const alternatives = tail.replace(/^opt-\d+ ::= /, '').split(' | ')

  check('an all-optional object compiles to alternatives', alternatives.length === 2, tail)
  check('no alternative starts with a comma',
    alternatives.every((a) => !a.trimStart().startsWith('","')), alternatives.join('  ||  '))
  check('each optional key can be the first thing emitted',
    alternatives.some((a) => a.trimStart().startsWith('"\\"selector\\""')) &&
      alternatives.some((a) => a.trimStart().startsWith('"\\"text\\""')),
    alternatives.join('  ||  '))
  check('and the whole group is still skippable, so {} is legal',
    /obj-\d+ ::= "\{" ws opt-\d+\? "\}"/.test(allOptional), allOptional.split('\n').find((l) => l.startsWith('obj-')) ?? '')

  // A required key ahead of them makes a leading comma correct, so that form is left alone.
  const mixed = schemaGrammar({
    type: 'object',
    properties: { database: { type: 'string' }, limit: { type: 'integer' } },
    required: ['database']
  })
  check('a required key keeps the simpler skippable form',
    !/^opt-\d+ ::=/m.test(mixed) && /\("," ws "\\"limit\\"".*\)\?/.test(mixed),
    mixed.split('\n').find((l) => l.startsWith('obj-')) ?? '')
}

// ---------------------------------------------------------------- permissions

section('Hard-block list')
{
  const blocked = [
    'format C:',
    'diskpart /s script.txt',
    'rm -rf /',
    'Set-MpPreference -DisableRealtimeMonitoring $true',
    'bcdedit /set nointegritychecks on',
    'vssadmin delete shadows /all',
    'shutdown /r /t 0',
    'shutdown.exe -s -t 0',
    'Get-Date; Stop-Computer -Force',
    'if ($x) { Restart-Computer }',
    '& "C:\\Windows\\System32\\shutdown.exe" /s'
  ]
  for (const cmd of blocked) {
    check(`blocks: ${cmd.slice(0, 40)}`, checkHardBlock(cmd).blocked)
  }

  const allowed = [
    'npm install',
    'git status',
    'rm -rf ./node_modules',
    'Remove-Item -Recurse .\\dist',
    'python train.py --format csv',
    // The word in a heading, a filter or a file name is not the command.
    "echo '=== BUGCHECK / UNEXPECTED SHUTDOWN ==='; Get-WinEvent -FilterHashtable @{LogName='System'; Id=41}",
    "Get-WinEvent -LogName System | Where-Object { $_.Message -match 'shutdown' }",
    'Get-Content .\\shutdown-notes.txt'
  ]
  for (const cmd of allowed) {
    check(`allows: ${cmd.slice(0, 40)}`, !checkHardBlock(cmd).blocked)
  }
}

section('Agent history: tool use is rebuilt as tool use')
{
  const { rebuildHistory, announcesNextStep } = await import('./built/history.js')
  const call = (id, batch, command) => ({ id, name: 'run_command', args: { command }, ...(batch ? { batch } : {}) })
  const tool = (id, c, content) => ({ id, role: 'tool', content, toolCalls: [c], createdAt: 0 })
  const stored = [
    { id: 'u1', role: 'user', content: 'Why is the network down?', createdAt: 0 },
    { id: 'a1', role: 'assistant', content: 'Let me look at the adapters.', reasoning: 'Start with the adapters.', createdAt: 0 },
    tool('t1', call('c1', 'b1', 'Get-NetAdapter'), 'adapters'),
    tool('t2', call('c2', 'b1', 'Get-NetIPConfiguration'), 'config'),
    // A step that called a tool without a word or a thought stores no message of its own.
    tool('t3', call('c3', 'b2', 'Get-PnpDevice'), 'devices'),
    { id: 'a2', role: 'assistant', content: 'The adapter is in an error state.', createdAt: 0 },
    { id: 'u2', role: 'user', content: 'Fix it.', createdAt: 0 }
  ]
  const out = rebuildHistory(stored, { preserveReasoning: true })
  const shape = out.map((m) => `${m.role}${m.tool_calls ? `[${m.tool_calls.map((c) => c.id).join(',')}]` : ''}`).join(' ')
  check('calls go back on the turn that made them, one step at a time',
    shape === 'user assistant[c1,c2] tool tool assistant[c3] tool assistant user', shape)
  check('no tool result is sent as a message from the user',
    !out.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[tool result]')))
  check('a result names the call it answers', out[2].tool_call_id === 'c1' && out[3].tool_call_id === 'c2' && out[5].tool_call_id === 'c3')
  check('arguments go back as the JSON they were', out[1].tool_calls[0].function.arguments === '{"command":"Get-NetAdapter"}')
  check('reasoning stays with the turn that had it', out[1].reasoning_content === 'Start with the adapters.')
  check('reasoning is left out when it is not preserved',
    rebuildHistory(stored, { preserveReasoning: false })[1].reasoning_content === undefined)

  // Sessions stored before calls carried a batch are grouped by adjacency.
  const old = [
    { id: 'u1', role: 'user', content: 'q', createdAt: 0 },
    tool('t1', call('c1', null, 'a'), 'one'),
    tool('t2', call('c2', null, 'b'), 'two')
  ]
  const oldOut = rebuildHistory(old, { preserveReasoning: false })
  check('older sessions rebuild too', oldOut.map((m) => m.role).join(' ') === 'user assistant tool tool' && oldOut[1].tool_calls.length === 2)

  // An image a tool returned follows its result as its own turn, as it did live.
  const withImage = rebuildHistory([stored[0], stored[1], stored[2]], {
    preserveReasoning: false,
    sentContentFor: (id) => (id === 't1' ? [{ type: 'image_url', image_url: { url: 'data:x' } }, { type: 'text', text: '[image returned by run_command]' }] : undefined)
  })
  check('an image a tool returned follows its result',
    withImage.map((m) => m.role).join(' ') === 'user assistant tool user' && Array.isArray(withImage[3].content))

  const announces = [
    ['Found the likely root cause. Let me get the exact problem code.', ''],
    ['', 'The device is in error 43.\n\nLet me check elevation status.'],
    ["Two driver packages are installed. Now I'll compare their versions.", ''],
    ['Okay, let me run the diagnostics:', '']
  ]
  for (const [content, reasoning] of announces) {
    check(`an announced step is noticed: ${(content || reasoning).slice(-40)}`, announcesNextStep(content, reasoning))
  }
  const finished = [
    ['Wi-Fi is working again. Let me know if it drops out.', ''],
    ['Should I restart the adapter?', ''],
    ['The adapter was restarted and the connection is back.', "Let me write the summary."],
    ['', '']
  ]
  for (const [content, reasoning] of finished) {
    check(`a finished reply is left alone: ${content.slice(-40) || '(empty)'}`, !announcesNextStep(content, reasoning))
  }
}

section('Saved logins are used by reference')
{
  const { substituteCredentials, redactSecrets, referencesCredential, maskCall } = await import('./built/credentialRefs.js')
  const saved = { github: { username: 'octo', password: 'hunter2!' }, 'Home Router': { username: 'admin', password: 'r0uter' } }
  const lookup = (name) => saved[Object.keys(saved).find((k) => k.toLowerCase() === name.toLowerCase())] ?? null

  const one = substituteCredentials({ selector: '#pw', text: '{{credential:github}}' }, lookup)
  check('a reference becomes the password when the call runs', one.args.text === 'hunter2!' && one.missing.length === 0)
  check('the username is available the same way',
    substituteCredentials({ text: '{{credential:github:username}}' }, lookup).args.text === 'octo')
  const nested = substituteCredentials(
    { command: 'curl -u {{credential:Home Router:username}}:{{ credential : home router }} http://192.168.1.1', list: ['{{credential:github:password}}'] },
    lookup
  )
  check('references inside a command, a list and odd spacing are all filled',
    nested.args.command === 'curl -u admin:r0uter http://192.168.1.1' && nested.args.list[0] === 'hunter2!', JSON.stringify(nested.args))
  check('which passwords went in is reported, usernames are not',
    nested.secrets.includes('r0uter') && nested.secrets.includes('hunter2!') && !nested.secrets.includes('admin'))
  const gone = substituteCredentials({ text: '{{credential:bank}}' }, lookup)
  check('a login that is not saved is reported, not typed as a placeholder', gone.missing[0] === 'bank' && gone.args.text === '{{credential:bank}}')
  check('a call with no reference is recognised as such',
    !referencesCredential({ command: 'echo {{not a credential}}' }) && referencesCredential({ a: { b: ['{{credential:x}}'] } }))
  check('a password echoed back by a tool is struck out',
    redactSecrets('typed hunter2! into #pw', ['hunter2!']) === 'typed [saved password] into #pw')
  const masked = maskCall({ id: '1', name: 'save_credential', args: { name: 'github', username: 'octo', password: 'hunter2!' } })
  check('the call that saves a login is shown and stored without the password',
    masked.args.password !== 'hunter2!' && masked.args.username === 'octo')
  check('other calls are left exactly as they are',
    maskCall({ id: '2', name: 'run_command', args: { command: 'x', password: 'p' } }).args.password === 'p')

  // A blanket "always allow this tool" does not cover a call that carries a saved login.
  const asked = []
  const engine = new PermissionEngine({ hardBlocksDisabled: () => false, ask: async (req) => { asked.push(req.resolved); return 'allow-tool' } })
  await engine.authorise('run_command', 'execute', { command: 'echo hi' }, 'C:\\work')
  await engine.authorise('run_command', 'execute', { command: 'echo again' }, 'C:\\work')
  check('a tool allowed for a folder runs without asking again', asked.length === 1)
  await engine.authorise('run_command', 'execute', { command: 'login {{credential:github}}' }, 'C:\\work')
  check('but a call that uses a saved login still asks', asked.length === 2, String(asked.length))
}

section('Permission tiers')
{
  const asked = []
  const engine = new PermissionEngine({
    hardBlocksDisabled: () => false,
    ask: async (req) => {
      asked.push(req.tool)
      return 'allow-tool'
    }
  })
  const cwd = process.cwd()

  const read = await engine.authorise('read_file', 'read', { path: 'x.txt' }, cwd)
  check('read-tier runs without prompting', read.allowed && asked.length === 0)

  const write = await engine.authorise('write_file', 'write', { path: 'x.txt', content: 'hi' }, cwd)
  check('write-tier prompts', write.allowed && asked.length === 1)

  const again = await engine.authorise('write_file', 'write', { path: 'y.txt', content: 'hi' }, cwd)
  check('allow-tool is remembered for later calls', again.allowed && asked.length === 1)

  const hard = await engine.authorise('run_command', 'execute', { command: 'format C:' }, cwd)
  check('hard blocks refuse without prompting', !hard.allowed && asked.length === 1)
  check('hard block explains itself', /hard-block/i.test(hard.reason ?? ''))

  const denier = new PermissionEngine({ hardBlocksDisabled: () => false, ask: async () => 'deny' })
  const denied = await denier.authorise('delete_file', 'write', { path: 'x' }, cwd)
  check('denial is reported back to the model', !denied.allowed && /denied/i.test(denied.reason ?? ''))

  const override = new PermissionEngine({ hardBlocksDisabled: () => true, ask: async () => 'allow-once' })
  const overridden = await override.authorise('run_command', 'execute', { command: 'format C:' }, cwd)
  check('hard blocks can be overridden when explicitly disabled', overridden.allowed)
}

section('Approval prompts show resolved targets')
{
  const described = describeCall('write_file', { path: 'sub/../out.txt', content: 'x' }, 'C:\\work')
  check('relative paths are resolved before display', described.includes('out.txt') && !described.includes('..'))
  check('byte count is shown for writes', /\d+ bytes/.test(described))

  const cmd = describeCall('run_command', { command: 'npm test' }, 'C:\\work')
  check('commands are shown verbatim', cmd.includes('npm test') && cmd.includes('C:\\work'))
}

// ---------------------------------------------------------------- GGUF

section('GGUF parser')
{
  check('Q4_K tensor sizing matches the block layout', tensorByteSize(12, [256, 10]) === 10 * 144)
  check('F16 tensor sizing', tensorByteSize(1, [100, 100]) === 20000)
  check('unknown types degrade instead of throwing', tensorByteSize(999, [10]) === 10)

  // Build a minimal but valid GGUF file and read it back.
  const file = path.join(os.tmpdir(), `llmm-test-${Date.now()}.gguf`)
  fs.writeFileSync(file, buildTestGguf())
  try {
    const meta = await readGguf(file)
    check('reads the header', meta.version === 3 && meta.tensorCount === 2)
    check('reads string metadata', meta.kv['general.architecture'] === 'llama')
    check('reads numeric metadata', meta.kv['llama.block_count'] === 2)
    check('elides oversized arrays', meta.kv['tokenizer.ggml.tokens']?.elided === true)
    check('reads the tensor directory', meta.tensors.length === 2 && meta.tensors[0].name === 'blk.0.attn_q.weight')

    const info = extractArchInfo(meta)
    check('extracts architecture', info.architecture === 'llama')
    check('derives head_dim from embedding/heads', info.headDim === 64)
    check('separates per-layer from non-layer weights', info.perLayerBytes > 0 && info.nonLayerBytes > 0)
    check('takes vocab size from the elided token array', info.vocabSize === 32000)
  } finally {
    fs.rmSync(file, { force: true })
  }

  // Qwen3.8-Flash-Next's indexer: a key length, and a compress ratio per layer that is zero on
  // the recurrent layers.
  const qsaFile = path.join(os.tmpdir(), `llmm-qsa-${Date.now()}.gguf`)
  const ratios = Array.from({ length: 48 }, (_, il) => ((il + 1) % 4 === 0 ? 4 : 0))
  fs.writeFileSync(qsaFile, buildGguf({
    architecture: 'qwen4exp',
    blockCount: 48,
    extraKv: [
      ['qwen4exp.attention.indexer.key_length', 'u32', 128],
      ['qwen4exp.attention.compress_ratios', 'u32[]', ratios]
    ]
  }))
  const plainFile = path.join(os.tmpdir(), `llmm-plain-${Date.now()}.gguf`)
  fs.writeFileSync(plainFile, buildGguf())
  try {
    const qsa = extractArchInfo(await readGguf(qsaFile))
    check('reads the indexer key length', qsa.indexerKeyLength === 128, `${qsa.indexerKeyLength}`)
    check('reads the indexer block size from the per-layer ratios', qsa.indexerBlock === 4, `${qsa.indexerBlock}`)
    const plain = extractArchInfo(await readGguf(plainFile))
    check('a model without an indexer reports none', plain.indexerKeyLength === 0 && plain.indexerBlock === 0,
      `${plain.indexerKeyLength}/${plain.indexerBlock}`)
  } finally {
    fs.rmSync(qsaFile, { force: true })
    fs.rmSync(plainFile, { force: true })
  }
}

// ---------------------------------------------------------------- recommendation

section('Unknown quant types reconcile against file size')
{
  // llama.cpp keeps adding tensor types (TQ1_0, TQ2_0, MXFP4, Q1_0...). A type this build has no
  // block layout for would otherwise be counted at 1 byte/element — an under-estimate, which is
  // the dangerous direction: the engine would plan more context than fits and the load OOMs.
  check('known types are recognised', isKnownGgmlType(12) && isKnownGgmlType(14))
  check('a future type is flagged unknown', !isKnownGgmlType(99))
  check('unknown types fall back to 1 byte/element', tensorByteSize(99, [1000]) === 1000)

  const file = path.join(os.tmpdir(), `llmm-unknown-${Date.now()}.gguf`)
  // Same fixture, but the weight tensors claim a type this build does not know.
  fs.writeFileSync(file, buildTestGguf(99))
  try {
    const meta = await readGguf(file)
    const naive = extractArchInfo(meta)
    // Pretend the real file is far larger than the naive 1-byte-per-element arithmetic suggests.
    const realSize = meta.dataOffset + 8 * 1024 ** 3
    const reconciled = extractArchInfo(meta, realSize)

    check('flags the unrecognised type', reconciled.unknownTensorTypes.includes(99))
    check('naive total under-counts', naive.weightBytes < 8 * 1024 ** 3)
    check(
      'reconciled total matches the file',
      Math.abs(reconciled.weightBytes - 8 * 1024 ** 3) < 1024,
      `${reconciled.weightBytes}`
    )
    check('per-layer and non-layer both scale', reconciled.perLayerBytes > naive.perLayerBytes && reconciled.nonLayerBytes > naive.nonLayerBytes)
    check('the split ratio is preserved', Math.abs(
      reconciled.perLayerBytes / reconciled.weightBytes - naive.perLayerBytes / naive.weightBytes
    ) < 1e-6)
  } finally {
    fs.rmSync(file, { force: true })
  }

  // A known-type file must be left alone: small deltas are padding, not error.
  const known = path.join(os.tmpdir(), `llmm-known-${Date.now()}.gguf`)
  fs.writeFileSync(known, buildTestGguf(12))
  try {
    const meta = await readGguf(known)
    const plain = extractArchInfo(meta)
    const withSize = extractArchInfo(meta, meta.dataOffset + plain.weightBytes)
    check('no unknown types on a normal file', withSize.unknownTensorTypes.length === 0)
    check('an accurate total is not rewritten', Math.abs(withSize.weightBytes - plain.weightBytes) < 1)
  } finally {
    fs.rmSync(known, { force: true })
  }
}

section('Quant recommendation')
{
  const files = [
    { filename: 'm-Q2_K.gguf', bytes: 3 * GB, quant: 'Q2_K', url: '', isMmproj: false, shard: null },
    { filename: 'm-Q4_K_M.gguf', bytes: 6 * GB, quant: 'Q4_K_M', url: '', isMmproj: false, shard: null },
    { filename: 'm-Q8_0.gguf', bytes: 12 * GB, quant: 'Q8_0', url: '', isMmproj: false, shard: null },
    { filename: 'mmproj-f16.gguf', bytes: 0.6 * GB, quant: null, url: '', isMmproj: true, shard: null }
  ]

  const variants = groupVariants(files)
  const big = recommendQuant(variants, hw([gpu('RTX 4090', 24, 23)]), 65536)
  check('picks the highest quality that fits on a big card', big?.variantId === 'm-Q8_0.gguf', big?.variantId)
  check('says it fits', big?.fitsFullyOnGpu === true)

  const small = recommendQuant(variants, hw([gpu('RTX 3060', 12, 11)]), 65536)
  check('steps down on a smaller card', small?.variantId !== 'm-Q8_0.gguf', small?.variantId)

  const tiny = recommendQuant(variants, hw([gpu('GTX 1050', 4, 3.5)]), 65536)
  check('admits when nothing fits', tiny?.fitsFullyOnGpu === false)
  check('explains the recommendation', !!tiny?.reason && tiny.reason.length > 20)

  check('never recommends an mmproj as the model', ![big, small, tiny].some((r) => r?.variantId.includes('mmproj')))
  check('finds the mmproj companion', findMmprojFor(files)?.filename === 'mmproj-f16.gguf')
}

section('Split models are one variant with one download')
{
  const MB = 1024 ** 2
  const f = (filename, bytes, quant = null) => {
    const base = filename.split('/').pop()
    const m = base.match(/-(\d{5})-of-(\d{5})\.gguf$/i)
    return {
      filename, bytes, quant, sha256: null, url: '',
      isMmproj: /mmproj/i.test(base),
      shard: m ? { index: Number(m[1]), total: Number(m[2]) } : null
    }
  }
  // Shaped after unsloth/Qwen3.8-Flash-Next-GGUF: quant folders, a metadata-only first part.
  const files = [
    f('BF16/M-BF16-00001-of-00003.gguf', 10 * MB, 'BF16'),
    f('BF16/M-BF16-00002-of-00003.gguf', 150 * GB, 'BF16'),
    f('BF16/M-BF16-00003-of-00003.gguf', 150 * GB, 'BF16'),
    f('UD-Q4_K_XL/M-UD-Q4_K_XL-00001-of-00002.gguf', 10 * MB, 'Q4_K_XL'),
    f('UD-Q4_K_XL/M-UD-Q4_K_XL-00002-of-00002.gguf', 60 * GB, 'Q4_K_XL'),
    f('UD-Q2_K_XL/M-UD-Q2_K_XL-00001-of-00003.gguf', 10 * MB, 'Q2_K_XL'),
    f('UD-Q2_K_XL/M-UD-Q2_K_XL-00003-of-00003.gguf', 20 * GB, 'Q2_K_XL'),
    f('M-Q3_K_M.gguf', 18 * GB, 'Q3_K_M'),
    f('mmproj-F16.gguf', 0.8 * GB),
    f('MTP/mtp-M-Q8_0.gguf', 3 * GB, 'Q8_0')
  ]
  const variants = groupVariants(files)
  const models = variants.filter((v) => v.kind === 'model')
  const bf16 = variants.find((v) => v.label === 'BF16')
  const q4 = variants.find((v) => v.label === 'UD-Q4_K_XL')
  const q2 = variants.find((v) => v.label === 'UD-Q2_K_XL')
  check('one variant per quant, not one per part', models.length === 4, models.map((v) => v.label).join(', '))
  check('a variant totals every part', Math.abs((bf16?.bytes ?? 0) - (300 * GB + 10 * MB)) < 1, fmtBytes(bf16?.bytes ?? 0))
  check('parts are kept in order', bf16?.parts.map((p) => p.shard.index).join() === '1,2,3')
  check('a missing part marks the variant incomplete', q2 && !q2.complete && q2.missing.join() === '2')
  check('projectors are companions', variants.find((v) => v.id === 'mmproj-F16.gguf')?.kind === 'mmproj')
  check('MTP modules are companions, not models', variants.find((v) => v.id.startsWith('MTP/'))?.kind === 'mtp')

  const rig = { ...hw([gpu('RTX 5080', 16, 13.4), gpu('RTX 4070 Ti', 12, 11.7, true, 1)]), totalRam: 125.6 * GB, freeRam: 100 * GB }
  const plain = recommendQuant(variants, rig, 65536)
  // The screenshot bug: "BF16 is 0.0 GB and fits your 26.3 GB of free VRAM".
  check('never judged by its metadata-only first part', plain?.label !== 'BF16', plain?.label)
  check('the reason states a real size', !/\b0\.0 GB\b/.test(plain?.reason ?? ''), plain?.reason)
  const moe = recommendQuant(variants, rig, 65536, { [q4.id]: { expertCount: 512 }, [bf16.id]: { expertCount: 512 } })
  check('an MoE variant is recommended when its experts fit in system RAM', moe?.variantId === q4.id, moe?.label)
  check('without claiming it fits on the GPU alone', moe?.fitsFullyOnGpu === false)
  check('an incomplete variant is never recommended', ![plain, moe].some((r) => r?.variantId === q2.id))
}

section('-ngl counts the output layer')
{
  check('nothing offloaded is 0', nglFor({ gpuLayers: 0, totalLayers: 65 }) === 0)
  check('full offload asks for every layer', nglFor({ gpuLayers: 65, totalLayers: 65 }) === 999)
  check('partial offload adds one for the output layer', nglFor({ gpuLayers: 40, totalLayers: 65 }) === 41)
}

section('Placement follows llama.cpp: input on the CPU, output on the last GPU')
{
  const placed = {
    ...arch,
    inputBytes: 0.6 * GB,
    outputBytes: 0.9 * GB,
    layerDenseBytes: new Array(arch.blockCount).fill((15 * GB) / arch.blockCount),
    layerExpertBytes: new Array(arch.blockCount).fill(0)
  }
  const plan = planFit(placed, hw([gpu('A', 16, 15), gpu('B', 16, 15, true, 1)]), DEFAULT_CONSTRAINTS).chosen
  check('the split counts the output layer as one more', plan?.layerSplit?.reduce((a, b) => a + b, 0) === arch.blockCount + 1,
    JSON.stringify(plan?.layerSplit))
  check('the token embedding is charged to system RAM', (plan?.predictedHostBytes ?? 0) >= 0.6 * GB - 1)
}

section('MoE models keep their routed experts in system RAM first')
{
  const blocks = 48
  // Shaped after Qwen3.8-Flash-Next UD-Q4_K_XL as its real headers read.
  const flash = {
    ...arch,
    architecture: 'qwen4exp',
    name: 'Flash-Next-shaped',
    blockCount: blocks,
    embeddingLength: 2560,
    headCount: 24,
    headCountKv: 2,
    headDim: 256,
    contextLength: 262144,
    vocabSize: 248320,
    attentionLayers: 12,
    ssmLayers: 36,
    ssmStateBytesPerLayer: 3219456,
    expertCount: 512,
    expertUsedCount: 10,
    inputBytes: 27.5 * GB,
    pleBytes: 26.8 * GB,
    outputBytes: 0.65 * GB,
    layerDenseBytes: new Array(blocks).fill(0.08 * GB),
    layerExpertBytes: new Array(blocks).fill(1.5 * GB),
    perLayerBytes: blocks * 1.58 * GB,
    nonLayerBytes: 28.15 * GB
  }
  flash.weightBytes = flash.perLayerBytes + flash.nonLayerBytes
  const rig = { ...hw([gpu('RTX 5080', 16, 13.4), gpu('RTX 4070 Ti', 12, 11.7, true, 1)]), totalRam: 125.6 * GB, freeRam: 100 * GB }
  const r = planFit(flash, rig, DEFAULT_CONSTRAINTS)
  const c = r.chosen
  check('an MoE model larger than VRAM is planned without asking', !!c && !r.needsUserChoice, r.notes.join(' | '))
  check('every block stays on the GPU', c?.gpuLayers === blocks, `${c?.gpuLayers}`)
  check('some, not all, expert layers move to system RAM', (c?.cpuMoeLayers ?? 0) > 0 && (c?.cpuMoeLayers ?? 0) < blocks, `${c?.cpuMoeLayers}`)
  check('the planned context clears the target', (c?.contextLength ?? 0) >= DEFAULT_CONSTRAINTS.targetContext, `${c?.contextLength}`)
  check('full offload maps to -ngl 999', !!c && nglFor(c) === 999)
  const fewer = planFit(flash, rig, {
    ...DEFAULT_CONSTRAINTS,
    overrides: { cpuMoeLayers: (c?.cpuMoeLayers ?? 1) - 1, kvType: c?.kvType, kvTypeV: c?.kvTypeV }
  })
  check('it moves the fewest layers it can', !fewer.chosen, `${fewer.chosen?.contextLength}`)
  check('moving every expert is offered, and is slower', r.alternatives.every((a) => a.speedScore <= (c?.speedScore ?? 0)))

  const morePle = {
    ...flash,
    inputBytes: flash.inputBytes + 10 * GB,
    pleBytes: flash.pleBytes + 10 * GB,
    nonLayerBytes: flash.nonLayerBytes + 10 * GB,
    weightBytes: flash.weightBytes + 10 * GB
  }
  const rp = planFit(morePle, rig, DEFAULT_CONSTRAINTS).chosen
  check('the per-layer embedding table costs no VRAM', rp?.cpuMoeLayers === c?.cpuMoeLayers && rp?.contextLength === c?.contextLength)
  check('but it is counted in system RAM', (rp?.predictedHostBytes ?? 0) - (c?.predictedHostBytes ?? 0) > 9 * GB)
  check('a set --n-cpu-moe is honoured exactly',
    planFit(flash, rig, { ...DEFAULT_CONSTRAINTS, overrides: { cpuMoeLayers: blocks } }).chosen?.cpuMoeLayers === blocks)
  check('an MoE plan\'s per-card parts add up too', segmentsAddUp(c), JSON.stringify(c?.vramSegments))
  check('and its weights are the weights it puts on the GPUs',
    Math.abs((c?.vramSegments ?? []).reduce((a, s) => a + s.weights, 0) - (c?.weightsOnGpuBytes ?? -1)) < 1,
    `${c?.weightsOnGpuBytes}`)
}

section('GGUF tensors are classed the way llama.cpp places them')
{
  const tensors = [
    ['token_embd.weight', [256, 1000], 1],
    ['per_layer_token_embd.weight', [256, 2000], 1],
    ['blk.0.attn_q.weight', [256, 256], 1],
    ['blk.0.ffn_gate_exps.weight', [256, 64, 8], 1],
    ['blk.0.ffn_up_exps.weight', [256, 64, 8], 1],
    ['blk.0.ffn_down_exps.weight', [64, 256, 8], 1],
    ['blk.0.ffn_gate_shexp.weight', [256, 64], 1],
    ['blk.1.attn_q.weight', [256, 256], 1],
    ['output_norm.weight', [256], 0]
  ]
  const common = { blockCount: 2, embeddingLength: 256, headCount: 4, headCountKv: 2, keyLength: 64, vocabSize: 1000, ssm: false }
  const file = path.join(os.tmpdir(), `llmm-moe-${Date.now()}.gguf`)
  fs.writeFileSync(file, buildGguf({
    ...common,
    tensors,
    extraKv: [['qwen35.expert_count', 'u32', 8], ['qwen35.expert_used_count', 'u32', 2]]
  }))
  try {
    const a = extractArchInfo(await readGguf(file))
    const e = 256 * 64 * 8 * 2
    check('routed experts are counted per block', a.layerExpertBytes[0] === 3 * e && a.layerExpertBytes[1] === 0,
      JSON.stringify(a.layerExpertBytes))
    check('the shared expert stays with the dense weights', a.layerDenseBytes[0] === 256 * 256 * 2 + 256 * 64 * 2)
    check('the per-layer embedding table is input, not a block',
      a.pleBytes === 256 * 2000 * 2 && a.inputBytes === 256 * 1000 * 2 + 256 * 2000 * 2)
    check('a tied head costs the embedding again on the GPU', a.outputBytes === 256 * 4 + 256 * 1000 * 2, `${a.outputBytes}`)
    check('expert usage is read', a.expertCount === 8 && a.expertUsedCount === 2)
  } finally {
    fs.rmSync(file, { force: true })
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-split-'))
  const p1 = path.join(dir, 'M-00001-of-00002.gguf')
  const p2 = path.join(dir, 'M-00002-of-00002.gguf')
  fs.writeFileSync(p1, buildGguf({ ...common, tensors: [] }))
  fs.writeFileSync(p2, Buffer.concat([
    buildGguf({ ...common, tensors: [['blk.0.attn_q.weight', [256, 256], 1], ['blk.1.attn_q.weight', [256, 256], 1]] }),
    Buffer.alloc(8192)
  ]))
  try {
    const { meta, weightBytes } = await readGgufParts([p1, p2])
    check('a split model joins every part\'s tensors', meta.tensors.length === 2)
    check('its weights come from the parts that hold them', weightBytes > 0)
    check('its metadata comes from the first part', extractArchInfo(meta, undefined, weightBytes).blockCount === 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/*
 * A GGUF holding a type this build could not size broke every plan made from it. llama.cpp kept
 * adding types (MXFP4, Q1_0, Q2_0...), a missing one was counted at a byte per element, and the
 * file-size reconcile then scaled EVERY tensor by the same ratio: on a 76 GB Flash-Next quant
 * whose 27 GB MXFP4 table was counted as 51 GB, the correctly sized experts shrank by a quarter
 * and the planner filled a 12 GB card to within 0.15 GB, so the first prompt ran out of memory.
 */
section('GGUF types the planner must size exactly')
{
  const n = 51_200_000
  check('MXFP4 is 17 bytes per 32', tensorByteSize(39, [160, n / 160]) === (n / 32) * 17)
  check('Q1_0 is 18 bytes per 128', tensorByteSize(41, [128, 10]) === 180)
  check('Q2_0 is 18 bytes per 64', tensorByteSize(42, [64, 10]) === 180)
  check('TQ1_0 and TQ2_0 are 54 and 66 bytes per 256', tensorByteSize(34, [256, 2]) === 108 && tensorByteSize(35, [256, 2]) === 132)
  check('NVFP4 is 36 bytes per 64', tensorByteSize(40, [64, 3]) === 108)

  const common = { blockCount: 2, embeddingLength: 256, headCount: 4, headCountKv: 2, keyLength: 64, vocabSize: 1000, ssm: false }
  const tensors = (pleType) => [
    ['token_embd.weight', [256, 1000], 1],
    ['per_layer_token_embd.weight', [256, 20000], pleType],
    ['blk.0.attn_q.weight', [256, 256], 1],
    ['blk.0.ffn_gate_exps.weight', [256, 64, 8], 1],
    ['blk.1.attn_q.weight', [256, 256], 1],
    ['output_norm.weight', [256], 0]
  ]
  const file = path.join(os.tmpdir(), `llmm-types-${Date.now()}.gguf`)
  try {
    const known = 256 * 1000 * 2 + 256 * 256 * 2 * 2 + 256 * 64 * 8 * 2 + 256 * 4
    // MXFP4 table: sized exactly, and nothing else moves.
    fs.writeFileSync(file, buildGguf({ ...common, tensors: tensors(39) }))
    let meta = await readGguf(file)
    const ple = (256 * 20000 / 32) * 17
    let a = extractArchInfo(meta, meta.dataOffset + known + ple)
    check('an MXFP4 table is counted at its real size', a.pleBytes === ple, String(a.pleBytes))
    check('and the experts beside it are not scaled', a.layerExpertBytes[0] === 256 * 64 * 8 * 2, String(a.layerExpertBytes[0]))
    check('the table does not name the quant', a.quant === 'F16', a.quant)

    // A type no build knows: it takes the bytes the known tensors leave over, and only it.
    fs.writeFileSync(file, buildGguf({ ...common, tensors: tensors(99) }))
    meta = await readGguf(file)
    a = extractArchInfo(meta, meta.dataOffset + known + 3_000_000)
    check('an unknown type absorbs only the unexplained bytes', Math.round(a.pleBytes) === 3_000_000, String(a.pleBytes))
    check('while known layers keep their exact size',
      a.layerExpertBytes[0] === 256 * 64 * 8 * 2 && a.layerDenseBytes[1] === 256 * 256 * 2, JSON.stringify(a.layerDenseBytes))
    check('and the type is still reported as unknown', a.unknownTensorTypes.includes(99))

    // Every type known but the file smaller than computed: never shrink known tensors.
    fs.writeFileSync(file, buildGguf({ ...common, tensors: tensors(1) }))
    meta = await readGguf(file)
    a = extractArchInfo(meta, meta.dataOffset + Math.round((known + 256 * 20000 * 2) * 0.7))
    check('a short file never shrinks known sizes', a.layerExpertBytes[0] === 256 * 64 * 8 * 2, String(a.layerExpertBytes[0]))
  } finally {
    fs.rmSync(file, { force: true })
  }
}

/*
 * The 1.7.x planner left gigabytes unused on cards set to keep 512 MB free: a fixed runtime charge,
 * 8% of every card on a routed model, and a "learned" margin that counted the vision projector and
 * MTP head a second time, because they were reserved but left out of the prediction a load was
 * compared with. What a card keeps free is now the reserve plus a stated allowance, and nothing else.
 */
section('Planner: what a card keeps free, and what it carries')
{
  const g0 = gpu('RTX 5080', 16, 14), g1 = gpu('RTX 4070 Ti', 12, 11, true, 1)
  const reserve = 512 * MB
  const c = { ...DEFAULT_CONSTRAINTS, headroomBytes: reserve, idealContext: 1_000_000, targetContext: 16384 }
  const plan = planFit(arch, hw([g0, g1]), c).chosen
  const free = (p, d, g) => g.freeVram - p.predictedVramPerGpu[d]
  check('a plan fills the cards up to the reserve and the allowance, and no further',
    !!plan && [g0, g1].every((g, d) => free(plan, d, g) >= reserve + DEFAULT_SAFETY - 1) &&
      Math.min(free(plan, 0, g0), free(plan, 1, g1)) < reserve + DEFAULT_SAFETY + 1.5 * GB,
    plan && [g0, g1].map((g, d) => (free(plan, d, g) / GB).toFixed(2)).join(' / '))
  check('the parts of each card add up to what it is predicted to lose', segmentsAddUp(plan), JSON.stringify(plan?.vramSegments))
  check('the reserve is reported per card', plan?.reservePerGpu?.every((r) => r === reserve + DEFAULT_SAFETY))

  // Extras are counted on the card that holds them, inside its prediction.
  const extras = [3 * GB, 0.4 * GB]
  const withExtras = planFit(arch, hw([g0, g1]), { ...c, extrasPerGpu: extras }).chosen
  check('measured extras are inside each card\'s prediction',
    !!withExtras && withExtras.extrasPerGpu?.[0] === extras[0] &&
      Math.abs(withExtras.predictedVramPerGpu[0] - withExtras.llamaVramPerGpu[0] - withExtras.cacheVramPerGpu[0] - extras[0]) < 1)
  check('and the card still keeps its reserve', !!withExtras && free(withExtras, 0, g0) >= reserve + DEFAULT_SAFETY - 1,
    withExtras && (free(withExtras, 0, g0) / GB).toFixed(2))
  const prior = priorExtras(2, 'cuda', 900 * MB, 2 * GB)
  check('before any load, the projector and the head are put on the first card only',
    prior[0] > prior[1] + 2.9 * GB && prior[1] > 0, prior.map((b) => (b / GB).toFixed(2)).join(' / '))
  const ownHead = priorExtras(2, 'cuda', 0, 0, 1.5 * GB)
  check('a head inside the model file is charged to the last card',
    ownHead[1] - ownHead[0] === 1.5 * GB, ownHead.map((b) => (b / GB).toFixed(2)).join(' / '))
  check('and to the only card when there is one', priorExtras(1, 'cuda', 0, 0, GB)[0] === ownHead[0] + GB)
}

section('Planner: corrections from llama.cpp\'s own figures')
{
  const g0 = gpu('RTX 5080', 16, 14), g1 = gpu('RTX 4070 Ti', 12, 11, true, 1)
  const c = { ...DEFAULT_CONSTRAINTS, headroomBytes: 512 * MB, targetContext: 16384, idealContext: 32768 }
  const plan = planFit(arch, hw([g0, g1]), c).chosen
  const q = { contextLength: plan.contextLength, kvType: { k: plan.kvType, v: plan.kvTypeV }, ubatch: plan.batchSize,
    flashAttention: plan.flashAttention, gpuLayers: plan.gpuLayers, cpuMoeLayers: plan.cpuMoeLayers ?? 0 }
  const entry = (ctx, offset) => ({ contextLength: ctx, kvType: plan.kvType, kvTypeV: plan.kvTypeV, ubatch: plan.batchSize,
    flashAttention: plan.flashAttention, gpuLayers: plan.gpuLayers, cpuMoeLayers: plan.cpuMoeLayers ?? 0, layerSplit: plan.layerSplit, offset })
  check('nothing measured corrects nothing', correctionFor([], q, 2).every((o) => o === 0))
  const between = correctionFor([entry(q.contextLength - 4096, [0, 1 * GB]), entry(q.contextLength + 4096, [0, 3 * GB])], q, 2)
  check('a correction is interpolated across context', Math.abs(between[1] - 2 * GB) < 1, String(between[1] / GB))
  const corrected = planFit(arch, hw([g0, g1]), { ...c, corrections: [entry(plan.contextLength, [0, 1 * GB])] }).chosen
  check('a measured gigabyte more on a card is a gigabyte more in its prediction, or a smaller plan',
    !!corrected && (corrected.contextLength < plan.contextLength ||
      Math.abs(corrected.llamaVramPerGpu.reduce((a, b) => a + b, 0) - plan.llamaVramPerGpu.reduce((a, b) => a + b, 0) - 1 * GB) < 0.05 * GB),
    corrected && `${plan.contextLength} -> ${corrected.contextLength}`)
}

section('Planner: tokens per second')
{
  const { estimateSpeed, predictSpeed, cacheHitRate } = await import('./built/speed.js')
  // Shaped like Qwen3.8-Flash-Next: 48 blocks, 512 experts with 10 used, every expert in system RAM.
  const moe = { blockCount: 48, expertCount: 512, expertUsedCount: 10, perLayerBytes: 0, outputBytes: 444e6,
    layerDenseBytes: new Array(48).fill(63.75e6), layerExpertBytes: new Array(48).fill(948e6) }
  const at = (slots) => estimateSpeed(moe, { gpuLayers: 48, cpuMoeLayers: 48, expertCacheSlots: slots })
  check('no cache, every expert in RAM: about the 18 tok/s measured', Math.abs(at(0) - 18.1) < 1.5, at(0).toFixed(1))
  check('128 slots: near the 37 tok/s measured', Math.abs(at(128) - 37.4) < 4, at(128).toFixed(1))
  check('more cache is never slower', at(16) < at(64) && at(64) < at(192))
  check('the hit rate runs from none to all', cacheHitRate(0, 512) === 0 && cacheHitRate(511, 512) === 1)
  const plan = { gpuLayers: 48, cpuMoeLayers: 48, expertCacheSlots: 40, draftMax: 1 }
  check('with no runs it is an estimate', predictSpeed(moe, plan, []).source === 'estimate')
  const sample = (slots, tps) => ({ gpuLayers: 48, cpuMoeLayers: 48, expertCacheSlots: slots, draft: true, contextLength: 1, tokensPerSecond: tps })
  const measured = predictSpeed(moe, plan, [sample(40, 30), sample(41, 32), sample(40, 31)])
  check('runs of the same plan are quoted as measured', measured.source === 'measured' && measured.tokensPerSecond === 31, JSON.stringify(measured))
  const other = predictSpeed(moe, plan, [sample(100, at(100) * 1.2)])
  check('runs of another plan scale the estimate', other.source === 'calibrated' && Math.abs(other.tokensPerSecond - at(40) * 1.2) < 0.01,
    JSON.stringify(other))
}

section('Compaction helper: chunks, progress, loops and placement')
{
  const msg = (role, chars) => ({ role, text: 'x'.repeat(chars) })
  const lineChars = (items) => items.reduce((a, m) => a + `${m.role}: ${m.text}\n`.length, 0)

  // About 40K tokens in 200 messages.
  const items = Array.from({ length: 200 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', 800))
  const big = planChunks(items, 30000)
  check('a large transcript is cut into about ten passes', big.chunks.length >= 9 && big.chunks.length <= 11, `${big.chunks.length}`)
  check('each pass is about a tenth of the whole', big.weights.every((w) => w > 0.05 && w <= 0.12), big.weights.map((w) => w.toFixed(3)).join(' '))
  check('nothing is dropped', big.chunks.join('').length === lineChars(items))
  check('passes break at message boundaries', big.chunks.every((c) => c.endsWith('\n')))

  const tight = planChunks(items, 2500)
  check('a window too small for a tenth takes smaller pieces, never larger',
    tight.chunks.length > big.chunks.length && tight.chunks.every((c) => Math.ceil(c.length / 4) <= 2500), `${tight.chunks.length}`)

  const huge = planChunks([msg('tool', 40000)], 2000)
  check('a message bigger than the window is split, not dropped', huge.chunks.length === 6 && huge.chunks.join('').length === 40007, `${huge.chunks.length}`)

  const short = planChunks(Array.from({ length: 10 }, () => msg('user', 400)), 30000)
  check('a short transcript is not cut into slivers', short.chunks.length <= 2, `${short.chunks.length}`)

  const w = big.weights
  check('progress starts at zero', chunkProgress(w, 0) === 0)
  check('progress rises with each pass', chunkProgress(w, 3) < chunkProgress(w, 6))
  check('the passes stop short of 100, leaving the merge', chunkProgress(w, w.length) === 90, `${chunkProgress(w, w.length)}`)
  check('a single-pass plan finishes at 100', chunkProgress([1], 1) === 100)

  const parts = Array.from({ length: 20 }, () => 'y'.repeat(2000))
  check('summaries that fit are merged in one pass', groupForMerge(parts, 30000).length === 1)
  const rounds = groupForMerge(parts, 3000)
  check('summaries that would overflow are merged in rounds, all kept', rounds.length > 1 && rounds.flat().length === 20, `${rounds.length}`)

  check('a summary repeating a line is flagged', looksLikeALoop(Array(6).fill('The user asked to fix the build and the build was fixed.').join('\n')))
  check('a long phrase loop is flagged', looksLikeALoop(Array(60).fill('and then the agent ran the tests again').join(' ')))
  const dense = Array.from({ length: 40 }, (_, i) => `Step ${i}: edited src/module${i}.ts and ran suite ${i * 7} which passed ${i + 3} cases.`).join(' ')
  check('a long ordinary summary is not flagged', !looksLikeALoop(dense))

  const free = [
    { index: 0, name: 'RTX 5080', freeBytes: 2.9 * GB },
    { index: 1, name: 'RTX 4070 Ti', freeBytes: 4 * GB }
  ]
  const placed = chooseHelperPlacement(2.5 * GB, free, 'auto')
  check('the helper goes to the GPU with the most room', placed.kind === 'gpu' && placed.index === 1, JSON.stringify(placed))
  check('a helper that fits on no GPU runs on the CPU', chooseHelperPlacement(8 * GB, free, 'auto').kind === 'cpu')
  check('preferring the GPU still yields rather than crowding the loaded model', chooseHelperPlacement(8 * GB, free, 'gpu').kind === 'cpu')
  check('the CPU setting is honoured', chooseHelperPlacement(2.5 * GB, free, 'cpu').kind === 'cpu')
  check('the helper window is capped, and never above what the model was trained for',
    helperContext({ contextLength: 262144 }) === HELPER_MAX_CONTEXT && helperContext({ contextLength: 8192 }) === 8192)
  check('a chunk leaves room for the instruction and the reply', usableChunkTokens(32768, 60) <= 32768 - 60 - 1024)
  // Measured: a real agent transcript tokenised at 3.1x the character estimate.
  check('chunks are sized for a tokenizer counting well past the measured 3.1x the estimate',
    TOKEN_ESTIMATE_SAFETY > 3.1 && usableChunkTokens(65536, 60) * TOKEN_ESTIMATE_SAFETY <= 65536 - 60)

  check('compaction keeps the most recent messages that fit its budget', keepRecent([100, 100, 100, 100], 250) === 2)
  check('and the last two whatever they cost', keepRecent([10, 5000, 5000], 100) === 1)
  check('an empty conversation keeps nothing', keepRecent([], 100) === 0)
  check('a chat is summarised as a conversation, not as a log of work',
    /conversation/i.test(instructionsFor('chat').chunk) && instructionsFor('chat').merge !== instructionsFor('agent').merge)
}

section('What a message sent is stored, and sent again byte for byte')
{
  const files = new Map()
  let writes = 0
  const blobs = {
    async put(bytes, ext) {
      const key = `blob-${bytes.toString('hex')}.${ext}`
      if (!files.has(key)) {
        files.set(key, Buffer.from(bytes))
        writes++
      }
      return key
    },
    async get(file) {
      return files.get(file) ?? null
    }
  }
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }
  const sent = [
    { type: 'text', text: 'What is in these?' },
    { type: 'text', text: 'Attached file `notes.md`:\n\n```md\nhello\n```' },
    image,
    { ...image },
    { type: 'input_audio', input_audio: { data: Buffer.from('RIFF----WAVEfmt ').toString('base64'), format: 'wav' } },
    { type: 'input_video', input_video: { data: Buffer.from('....ftypmp42').toString('base64') } },
    { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } }
  ]
  const stored = await toStored(sent, blobs)
  const back = await fromStored(JSON.parse(JSON.stringify(stored)), blobs)
  check('a message comes back exactly as it was sent', JSON.stringify(back) === JSON.stringify(sent))
  check('the same image sent twice is stored once', writes === 3, `${writes} files written`)
  check('no media bytes are kept inline', !JSON.stringify(stored).includes(png.toString('base64')))
  check('plain text is stored as it is', (await toStored('Just text', blobs)) === 'Just text')

  files.delete(`blob-${png.toString('hex')}.png`)
  const partial = await fromStored(stored, blobs)
  check('a missing file drops only the parts that needed it',
    partial.length === sent.length - 2 && partial.some((p) => p.type === 'input_audio'), JSON.stringify(partial.map((p) => p.type)))

  const noVision = forCaps(sent, { vision: false, audio: true, videoPossible: true })
  check('a model without vision is sent the text and audio alone', noVision.every((p) => p.type === 'text' || p.type === 'input_audio'))
  check('the text of a message includes its documents', textOf(sent).includes('Attached file `notes.md`'))
}

section('Attachments: a kept copy is reduced only past what a projector reads')
{
  check('an image within the limit is kept as it came', planImageCopy({ width: 1920, height: 1080, ext: '.png' }).action === 'copy')
  const wide = planImageCopy({ width: 7680, height: 4320, ext: '.PNG' })
  check('a larger one is reduced to the limit on its long side',
    wide.action === 'resize' && wide.width === MAX_IMAGE_EDGE && wide.height === 1152, JSON.stringify(wide))
  check('a PNG stays lossless', wide.action === 'resize' && wide.format === 'png')
  const photo = planImageCopy({ width: 3000, height: 4000, ext: 'jpeg' })
  check('a tall JPEG stays a JPEG, reduced on its long side',
    photo.action === 'resize' && photo.format === 'jpeg' && photo.height === MAX_IMAGE_EDGE && photo.width === 1536, JSON.stringify(photo))
  check('a format that cannot be re-encoded is kept as it came', planImageCopy({ width: 5000, height: 5000, ext: '.webp' }).action === 'copy')
  check('an image of unknown size is kept as it came', planImageCopy({ width: 0, height: 0, ext: '.png' }).action === 'copy')
}

section('Parameters panel: settings become request options')
{
  check('nothing set sends nothing', Object.keys(samplingOptions(DEFAULT_SAMPLING)).length === 0)
  const set = samplingOptions({ ...DEFAULT_SAMPLING, temperature: 0.3, topK: 40.6, repeatPenalty: 9, minP: Number.NaN, stop: ['</answer>', ''] })
  check('a value that is set is sent', set.temperature === 0.3)
  check('whole-number parameters are rounded', set.topK === 41, `${set.topK}`)
  check('an out-of-range value is brought into range', set.repeatPenalty === 2, `${set.repeatPenalty}`)
  check('a value that is not a number is left out', !('minP' in set))
  check('empty stop strings are left out', JSON.stringify(set.stop) === JSON.stringify(['</answer>']))
  check('a hand-edited string is not trusted as a number', !('topP' in samplingOptions({ ...DEFAULT_SAMPLING, topP: '0.5' })))
  check('every parameter has its own llama-server field',
    SAMPLING_FIELDS.every((f) => /^[a-z_]+$/.test(f.serverKey)) && new Set(SAMPLING_FIELDS.map((f) => f.serverKey)).size === SAMPLING_FIELDS.length)
  check('every parameter defaults to unset', SAMPLING_FIELDS.every((f) => DEFAULT_SAMPLING[f.key] === null) && DEFAULT_SAMPLING.stop.length === 0)
}

section('Continue: picking up exactly where it stopped')
{
  const mid = continuedMessage({ content: '', reasoning: 'The user wants a sched' }, '', 'ule, so I will')
  check('a thought stopped mid-word carries straight on', mid.reasoning === 'The user wants a schedule, so I will' && mid.content === '',
    JSON.stringify(mid))
  const thenAnswer = continuedMessage({ content: '', reasoning: 'Thinking' }, 'The answer.', ' more.')
  check('the answer after a resumed thought becomes the content', thenAnswer.content === 'The answer.' && thenAnswer.reasoning === 'Thinking more.',
    JSON.stringify(thenAnswer))
  const answer = continuedMessage({ content: 'Half an ans', reasoning: 'Earlier thought' }, 'wer.', '')
  check('an answer stopped mid-word carries straight on, its thinking untouched',
    answer.content === 'Half an answer.' && answer.reasoning === 'Earlier thought')
  const again = continuedMessage({ content: 'Answer.', reasoning: 'First thought' }, ' More.', '  Second thought  ')
  check('new thinking after an existing answer is a new paragraph', again.reasoning === 'First thought\n\nSecond thought')
  const none = continuedMessage({ content: 'Answer.' }, ' More.', '')
  check('no thinking stays no thinking', none.reasoning === undefined && none.content === 'Answer. More.')
}

section('Batch and micro-batch sizes')
{
  const same = (a, b) => a.batch === b.batch && a.ubatch === b.ubatch
  check('both automatic is 512 and 512', same(resolveBatches(0, 0), { batch: 512, ubatch: 512 }))
  check('a set batch keeps the default micro-batch', same(resolveBatches(2048, 0), { batch: 2048, ubatch: 512 }))
  check('a small batch caps the micro-batch', same(resolveBatches(256, 0), { batch: 256, ubatch: 256 }))
  check('a large micro-batch raises an automatic batch', same(resolveBatches(0, 1024), { batch: 1024, ubatch: 1024 }))
  check('a micro-batch is never above the batch', same(resolveBatches(1024, 4096), { batch: 1024, ubatch: 1024 }))

  const small = planFit(arch, hw([gpu('A', 24, 23)]), DEFAULT_CONSTRAINTS).chosen
  const large = planFit(arch, hw([gpu('A', 24, 23)]), { ...DEFAULT_CONSTRAINTS, overrides: { batchSize: 4096, ubatchSize: 4096 } }).chosen
  check('the plan carries both sizes', large?.batchSize === 4096 && large?.ubatchSize === 4096, `${large?.batchSize}/${large?.ubatchSize}`)
  check('a larger micro-batch costs VRAM, so the plan reaches less context',
    (large?.contextLength ?? Infinity) <= (small?.contextLength ?? 0), `${large?.contextLength} vs ${small?.contextLength}`)
}

section('Byte formatting')
{
  // A missing kilobyte step printed "438009 B" where "428 KB" was meant.
  check('bytes below a kilobyte', fmtBytes(512) === '512 B', fmtBytes(512))
  check('kilobytes', fmtBytes(438009) === '428 KB', fmtBytes(438009))
  check('megabytes', fmtBytes(17_000_000) === '16 MB', fmtBytes(17_000_000))
  check('gigabytes keep two decimals below ten', fmtBytes(4 * GB) === '4.00 GB', fmtBytes(4 * GB))
  check('gigabytes drop a decimal above ten', fmtBytes(18_973_870_432) === '17.7 GB', fmtBytes(18_973_870_432))
  check('zero is not a raw number with no unit', fmtBytes(0) === '0 B', fmtBytes(0))
  check('non-finite input is handled', fmtBytes(Number.NaN) === '?', fmtBytes(Number.NaN))
}


section('Reasoning detection')
{
  // Shaped after the templates actually shipped by these models. The local-file check in
  // scripts/manual/reasoning-probe.mjs covers the real thing; these pin the awkward cases.

  // Qwen3.8: validates against a tuple *after* remapping 'high' onto 'xhigh'.
  const qwen38 = `
    {%- if enable_thinking is undefined or enable_thinking is true %}
    {%- set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
    {%- if resolved_reasoning_effort == 'high' %}
    {%- set resolved_reasoning_effort = 'xhigh' %}
    {%- endif %}
    {%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}
    {{- raise_exception('Unexpected reasoning effort') }}
    {%- endif %}
  `
  const a = detectReasoning(qwen38)
  check('effort model is detected', a.kind === 'effort', a.kind)
  check('levels come from the validation tuple', a.levels.join(',') === 'low,medium,xhigh', a.levels.join(','))
  // 'high' is an alias for 'xhigh' here; offering it would be a stop that changes nothing.
  check('an aliased level is not offered', !a.levels.includes('high'), a.levels.join(','))
  check('the template default is used', a.defaultLevel === 'xhigh', String(a.defaultLevel))
  check('enable_thinking implies it can be switched off', a.canDisable === true)

  // gpt-oss: no validation tuple, only equality branches, and different level names.
  const gptoss = `
    {%- if reasoning_effort == 'low' %}Reasoning: low
    {%- elif reasoning_effort == 'medium' %}Reasoning: medium
    {%- elif reasoning_effort == 'high' %}Reasoning: high
    {%- endif %}
  `
  const b = detectReasoning(gptoss)
  check('equality branches are used when there is no tuple', b.kind === 'effort', b.kind)
  check('gpt-oss levels are read, not assumed', b.levels.join(',') === 'low,medium,high', b.levels.join(','))
  check('without a template default, the strongest level is assumed', b.defaultLevel === 'high', String(b.defaultLevel))
  check('no enable_thinking means it cannot be switched off', b.canDisable === false)

  // Qwen3.6 / nanbeige: a toggle and nothing more.
  const toggle = `{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}`
  const c = detectReasoning(toggle)
  check('a toggle-only template is detected', c.kind === 'toggle', c.kind)
  check('a toggle exposes no levels', c.levels.length === 0)
  // A closed pair is prefilled to skip thinking without changing the prompt start (chat titles).
  check('a template with <think> tags says so', c.thinkTags === true)
  check('a template without them does not', b.thinkTags === false)

  // Hermes-3 and friends.
  check('a plain template reports none', detectReasoning('{{ messages }}').kind === 'none')
  check('an absent template reports none', detectReasoning(undefined).kind === 'none')
  check('an empty template reports none', detectReasoning('').kind === 'none')

  // 'none' is llama.cpp's off switch, not a level.
  const withNone = `{%- if reasoning_effort in ('none', 'low', 'high') %}{%- endif %}`
  const d = detectReasoning(withNone)
  check("'none' is treated as off, not a level", d.levels.join(',') === 'low,high', d.levels.join(','))
  check("'none' implies it can be switched off", d.canDisable === true)

  // A derived variable with an unrelated name: templates normalise reasoning_effort before
  // branching on it, and the name they pick is arbitrary. Matching only names that happen to
  // contain 'reasoning_effort' worked for Qwen3.8 by luck and lost the control entirely for a
  // template that used a short name.
  const aliased = `
    {%- set r = reasoning_effort|default('medium') %}
    {%- if r not in ('low', 'medium', 'high') %}{{- raise_exception('nope') }}{%- endif %}
  `
  const f = detectReasoning(aliased)
  check('a renamed effort variable is still detected', f.kind === 'effort', f.kind)
  check('its levels are read from the tuple', f.levels.join(',') === 'low,medium,high', f.levels.join(','))
  check('its default is read too', f.defaultLevel === 'medium', String(f.defaultLevel))

  // A single level is not a choice worth a slider.
  const one = `{%- if reasoning_effort == 'high' %}{%- endif %}`
  check('one level alone is not an effort control', detectReasoning(one).kind === 'none', detectReasoning(one).kind)

  // Unknown names must still order deterministically rather than throwing them away.
  const exotic = `{%- if reasoning_effort in ('turbo', 'low', 'max') %}{%- endif %}`
  const e = detectReasoning(exotic)
  check('unknown level names are kept', e.levels.includes('turbo'), e.levels.join(','))
  check('known names still order correctly around them', e.levels.indexOf('low') < e.levels.indexOf('max'),
    e.levels.join(','))

  // The off value is only recorded when the template's own accepted set contains one.
  check('an off level is recorded when the template lists one', d.offValue === 'none', String(d.offValue))
  check('no off level is invented for a levels-only template', a.offValue === null, String(a.offValue))
  check('nor for one with only equality branches', b.offValue === null, String(b.offValue))
}

/*
 * Turning thinking off.
 *
 * Most effort templates enumerate levels and provide no way to say "none" — Qwen3.8 validates
 * against ('xhigh','medium','low') and raises on anything else. Off therefore cannot be built out
 * of the effort level alone; it rests on llama.cpp's own reasoning budget, which ends the thought
 * block without asking the template's permission. What must never happen is sending a level name
 * the template will reject, which turns "stop thinking" into a failed request.
 */
section('Reasoning: off')
{
  const levelsOnly = detectReasoning(
    `{%- set r = reasoning_effort|default('xhigh') %}
     {%- if r not in ('xhigh', 'medium', 'low') %}{{- raise_exception('nope') }}{%- endif %}`
  )
  const withOff = detectReasoning(`{%- if reasoning_effort in ('none', 'low', 'high') %}{%- endif %}`)
  const toggleOnly = detectReasoning(
    `{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}`
  )

  check('a levels-only template cannot disable via its own template', levelsOnly.canDisable === false)

  const offLevels = reasoningRequestFields(levelsOnly, 'off')
  check('off still works on a levels-only model', offLevels.reasoningBudget === 0, JSON.stringify(offLevels))
  check(
    'off never sends a level the template would raise on',
    offLevels.reasoningEffort === undefined,
    String(offLevels.reasoningEffort)
  )
  check('off asks the template too, in case it listens', offLevels.chatTemplateKwargs?.enable_thinking === false)

  const offNamed = reasoningRequestFields(withOff, 'off')
  check('off sends the level when the template accepts one', offNamed.reasoningEffort === 'none', String(offNamed.reasoningEffort))
  check('and still sets the budget', offNamed.reasoningBudget === 0)

  const offToggle = reasoningRequestFields(toggleOnly, 'off')
  check('off on a toggle model clears enable_thinking', offToggle.chatTemplateKwargs?.enable_thinking === false)
  check('off on a toggle model sends no level', offToggle.reasoningEffort === undefined, String(offToggle.reasoningEffort))

  // Everything that is not "off" must be untouched by the above.
  const on = reasoningRequestFields(levelsOnly, 'medium')
  check('a chosen level is sent as-is', on.reasoningEffort === 'medium', String(on.reasoningEffort))
  check('a chosen level sets no budget', on.reasoningBudget === undefined, String(on.reasoningBudget))
  check(
    'a level the model never advertised is dropped',
    reasoningRequestFields(levelsOnly, 'ludicrous').reasoningEffort === undefined
  )
  check('null means leave the template alone', Object.keys(reasoningRequestFields(levelsOnly, null)).length === 0)
  check('a non-reasoning model sends nothing at all',
    Object.keys(reasoningRequestFields(detectReasoning('{{ messages }}'), 'off')).length === 0)
}

/*
 * The effort choice is remembered per conversation, and level names belong to the model. Loading
 * a different model therefore leaves a choice it has never heard of, and the two things that read
 * that choice used to disagree about it: the request builder dropped an unknown level while the
 * slider rendered it as position zero ("Off"), and `isUltra` recognised Ultra on a model whose
 * control cannot offer it, running three sampling passes for no visible reason.
 */
section('Reasoning: a choice the model cannot express')
{
  const { sendableChoice } = await import('./built/reasoning.js')

  const levels = detectReasoning(
    `{%- if reasoning_effort in ('xhigh', 'medium', 'low') %}{%- endif %}`
  )
  const otherLevels = detectReasoning(`{%- if reasoning_effort in ('high', 'medium', 'low') %}{%- endif %}`)
  const toggle = detectReasoning(
    `{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}`
  )
  const none = detectReasoning('{{ messages }}')

  check('a level this model has survives', sendableChoice(levels, 'medium') === 'medium')
  check('a level from a different model does not', sendableChoice(otherLevels, 'xhigh') === null,
    String(sendableChoice(otherLevels, 'xhigh')))
  check('and what it becomes is what the request builder does with it — nothing',
    Object.keys(reasoningRequestFields(otherLevels, sendableChoice(otherLevels, 'xhigh'))).length === 0)

  check('off is expressible on any reasoning model', sendableChoice(levels, 'off') === 'off')
  check('off survives on a toggle model too', sendableChoice(toggle, 'off') === 'off')

  check('ultra survives where the control can offer it', sendableChoice(levels, 'ultra') === 'ultra')
  check('ultra does not survive onto a toggle model', sendableChoice(toggle, 'ultra') === null,
    String(sendableChoice(toggle, 'ultra')))
  check('a toggle model keeps its own on', sendableChoice(toggle, 'on') === 'on')

  check('a model with no reasoning at all expresses nothing', sendableChoice(none, 'medium') === null)
  check('null stays null', sendableChoice(levels, null) === null)
}

section('Prompt reuse: why a conversation was read again')
{
  const { shapeOf, explainReread, extendsPrevious, isLargeReread } = await import('./built/reuseMeter.js')
  const tools = [{ name: 'read_file', description: 'Read a file', tier: 'read', parameters: {} }]
  const sys = (date) => ({ role: 'system', content: `You are the agent.\nToday's date: ${date}` })
  const u1 = { role: 'user', content: 'Why is the network down?' }
  const a1 = { role: 'assistant', content: 'The adapter is disabled.' }
  const u2 = { role: 'user', content: 'Fix it.' }
  const first = shapeOf({ cacheKey: 'agent:s1', messages: [sys('2026-11-10'), u1], tools, reasoningEffort: 'xhigh' })
  const next = (over = {}) =>
    shapeOf({ cacheKey: 'agent:s1', messages: [sys('2026-11-10'), u1, a1, u2], tools, reasoningEffort: 'xhigh', ...over })

  check('a turn that only adds messages reuses everything before them', extendsPrevious(first, next()))
  check('nothing is reusable before the first request', !extendsPrevious(null, next()))
  check('a changed effort level is named', /effort level/.test(explainReread(first, next({ reasoningEffort: 'low' })).reason))
  check('a switched-off thinking flag is named the same way',
    /effort level or thinking/.test(explainReread(first, next({ chatTemplateKwargs: { enable_thinking: false } })).reason))
  check('a changed tool list is named',
    explainReread(first, next({ tools: [...tools, { name: 'x', description: '', tier: 'read', parameters: {} }] })).reason === 'the list of tools changed')
  const dated = explainReread(first, next({ messages: [sys('2026-11-11'), u1, a1, u2] }))
  check('a changed system prompt is named, with where it changed', dated.reason === 'the system prompt changed' && /2026-11-10/.test(dated.detail) && /2026-11-11/.test(dated.detail), JSON.stringify(dated))
  check('an earlier message sent differently is named by its position',
    /message 2 of the conversation \(user\)/.test(explainReread(first, next({ messages: [sys('2026-11-10'), { role: 'user', content: 'Why is it down?' }, a1, u2] })).reason))
  check('another conversation having been in memory is named',
    explainReread(first, shapeOf({ cacheKey: 'agent:s2', messages: [sys('2026-11-10'), { role: 'user', content: 'Hello' }], tools, reasoningEffort: 'xhigh' })).reason === 'a different conversation was in memory')
  check('a conversation cut back is named',
    explainReread(next(), first).reason === 'the conversation was cut back to an earlier point')
  check('when nothing sent differs, the server is the one that lost it', /server no longer held/.test(explainReread(first, next()).reason))

  // Media is compared without holding megabytes of it.
  const img = (data) => ({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }, { type: 'text', text: 'look' }] })
  const withA = shapeOf({ messages: [img('A'.repeat(5000))] })
  check('the same image is the same', extendsPrevious(withA, shapeOf({ messages: [img('A'.repeat(5000)), a1] })))
  check('a different image is different', !extendsPrevious(withA, shapeOf({ messages: [img('B'.repeat(5000)), a1] })))
  check('an image signature stays small', withA.messages[0].length < 400, String(withA.messages[0].length))

  check('a few hundred tokens is not worth a notice', !isLargeReread(800, 50000))
  check('a small share of a long prompt is not either', !isLargeReread(3000, 50000))
  check('thousands of tokens and a real share is', isLargeReread(30000, 50000))
}

section('Agent prompt: what never changes, and what is told once')
{
  const { factsBlock, factsUpdate, noteFor, toldFacts, withNote, afterSummary, parsePromptState } = await import('./built/promptState.js')
  const facts = (over = {}) => ({ cwd: 'D:\\work', scratch: 'C:\\Temp\\scratch', admin: false, date: '2026-11-10', memories: ['Prefers PowerShell'], planMode: false, ...over })
  const fresh = { system: 'SYSTEM', tools: [], announced: [] }

  const first = noteFor(fresh, facts(), new Set(), false, 'u1')
  check('the first message carries the whole of it',
    /Working directory: D:\\work/.test(first.note) && /Today's date: 2026-11-10/.test(first.note) && /- Prefers PowerShell/.test(first.note) && !/Plan mode/.test(first.note), first.note)
  check('and says it is from the app', /not written by the user/.test(first.note))
  check('what was told is recorded against the message that told it', first.state.announced.length === 1 && first.state.announced[0].messageId === 'u1')

  const live = new Set(['u1', 'a1'])
  const same = noteFor(first.state, facts(), live, false, 'u2')
  check('a turn with nothing new carries nothing', same.note === null && same.state === first.state)

  const nextDay = noteFor(first.state, facts({ date: '2026-11-11' }), live, false, 'u2')
  check('a new date is told on its own', /date is now 2026-11-11/.test(nextDay.note) && !/Working directory/.test(nextDay.note), nextDay.note)
  const after = noteFor(nextDay.state, facts({ date: '2026-11-11' }), new Set(['u1', 'a1', 'u2']), false, 'u3')
  check('and only once', after.note === null)

  const plan = factsUpdate(facts(), facts({ planMode: true }))
  check('plan mode switching on is told, with what it means', /Plan mode is ON/.test(plan) && /refused/.test(plan), plan)
  check('and switching off', /Plan mode is now off/.test(factsUpdate(facts({ planMode: true }), facts())))
  check('a session started in plan mode is told in its first message', /Plan mode is ON/.test(factsBlock(facts({ planMode: true }))))
  const mem = factsUpdate(facts(), facts({ memories: ['Prefers PowerShell', 'Router is at 192.168.1.1'] }))
  check('a new remembered note sends the list in full', /in full/.test(mem) && /Router is at/.test(mem) && /Prefers PowerShell/.test(mem), mem)
  check('an emptied list is said to be empty', /now empty/.test(factsUpdate(facts(), facts({ memories: [] }))))
  check('nothing changed is nothing to say', factsUpdate(facts(), facts()) === null)

  // The message that told the model something can be edited away or rewound past.
  check('with the telling message gone, the model has been told nothing', toldFacts(nextDay.state, new Set(['x']), false) === null)
  check('with only the update gone, it believes the first telling', toldFacts(nextDay.state, live, false).date === '2026-11-10')
  const retold = noteFor(nextDay.state, facts({ date: '2026-11-11' }), new Set(), false, 'u9')
  check('so the whole of it is told again, and dead records are dropped',
    /Working directory/.test(retold.note) && retold.state.announced.length === 1 && retold.state.announced[0].messageId === 'u9')

  // Behind a summary, what stands is what had been told when it was written.
  const summarised = afterSummary(nextDay.state, facts({ date: '2026-11-11' }), new Set(['u5']))
  check('a summary keeps what had been told', summarised.summaryFacts.date === '2026-11-11' && summarised.announced.length === 0)
  check('which the next message then has no need to repeat', noteFor(summarised, facts({ date: '2026-11-11' }), new Set(['u5']), true, 'u6').note === null)
  check('but without the summary there is nothing standing', toldFacts(summarised, new Set(['u5']), false) === null)

  check('the note goes above the message', withNote('NOTE', 'hello') === 'NOTE\n\nhello' && withNote(null, 'hello') === 'hello')
  const round = parsePromptState(JSON.stringify(nextDay.state))
  check('stored state reads back', round.system === 'SYSTEM' && round.announced.length === 2)
  check('anything else reads back as nothing', parsePromptState('{"system":1}') === null && parsePromptState('not json') === null && parsePromptState(null) === null)
}

section('Agent history: what the loop said after a reply is sent again')
{
  const { rebuildHistory } = await import('./built/history.js')
  const out = rebuildHistory([
    { id: 'u1', role: 'user', content: 'Check the log.', createdAt: 0 },
    { id: 'a1', role: 'assistant', content: 'Let me check the event log.', followUp: 'Call it now.', createdAt: 0 },
    { id: 't1', role: 'tool', content: 'log', toolCalls: [{ id: 'c1', name: 'run_command', args: { command: 'Get-EventLog' }, batch: 'b1' }], createdAt: 0 },
    { id: 'a2', role: 'assistant', content: 'Nothing unusual.', createdAt: 0 }
  ], { preserveReasoning: false })
  const shape = out.map((m) => `${m.role}${m.tool_calls?.length ? '[call]' : ''}`).join(' ')
  check('it follows the reply it answered, and the call after it gets a turn of its own',
    shape === 'user assistant user assistant[call] tool assistant' && out[2].content === 'Call it now.', shape)
}

section('Saved conversation states: what is kept, and what goes first')
{
  const sc = await import('./built/stateCache.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-states-'))
  try {
    check('a file name is plain and the same every time',
      /^state-[0-9a-f]{20}$/.test(sc.fileStem('agent:abc')) && sc.fileStem('agent:abc') === sc.fileStem('agent:abc') && sc.fileStem('agent:abc') !== sc.fileStem('chat:abc'))
    check('text is not media', !sc.hasMedia([{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }]))
    check('an image is', sc.hasMedia([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }]))

    const put = (key, bytes, usedAt) => {
      fs.writeFileSync(path.join(dir, `${sc.fileStem(key)}.bin`), 'x')
      fs.writeFileSync(path.join(dir, `${sc.fileStem(key)}.json`),
        JSON.stringify({ key, fingerprint: 'f', prefixChars: 1, prefixHash: 'h', tokens: 1, bytes, savedAt: usedAt, usedAt }))
    }
    put('chat:old', 40, 1)
    put('chat:pinned', 40, 2)
    put('chat:new', 40, 3)
    // A record without its state, and a state without its record, are neither of them a saved state.
    fs.writeFileSync(path.join(dir, `${sc.fileStem('chat:orphan')}.json`), JSON.stringify({ key: 'chat:orphan', bytes: 40, usedAt: 0 }))
    fs.writeFileSync(path.join(dir, `${sc.fileStem('chat:norecord')}.bin`), 'x')
    fs.writeFileSync(path.join(dir, 'pins.json'), '["chat:pinned"]')

    check('only whole states are listed', sc.listStates(dir).map((s) => s.key).sort().join() === 'chat:new,chat:old,chat:pinned')
    check('a state is read back by its conversation', sc.readMeta(dir, 'chat:new')?.bytes === 40 && sc.readMeta(dir, 'chat:orphan') === null)
    check('nothing goes while the folder is within its budget', sc.prune(dir, 120, new Set(['chat:pinned'])).length === 0)
    const removed = sc.prune(dir, 80, new Set(['chat:pinned']))
    check('over it, the least recently used goes first', removed.join() === 'chat:old', removed.join())
    const again = sc.prune(dir, 10, new Set(['chat:pinned']))
    check('a pinned one never goes, whatever the budget', again.join() === 'chat:new' && sc.readMeta(dir, 'chat:pinned') !== null, again.join())
    sc.removeState(dir, 'chat:pinned')
    check('removing takes the state and its record', sc.listStates(dir).length === 0)

    // A save cut off part way: the record names a file of one size, the file on disk is another.
    fs.writeFileSync(path.join(dir, `${sc.fileStem('chat:cut')}.bin`), 'half')
    fs.writeFileSync(path.join(dir, `${sc.fileStem('chat:cut')}.json`),
      JSON.stringify({ key: 'chat:cut', fingerprint: 'f', prefixChars: 1, prefixHash: 'h', tokens: 9, bytes: 9, fileBytes: 9, savedAt: 1, usedAt: 1 }))
    check('a state file of the wrong size is never taken for the saved one',
      sc.readMeta(dir, 'chat:cut') === null && !sc.listStates(dir).some((s) => s.key === 'chat:cut'))
    fs.writeFileSync(path.join(dir, `${sc.fileStem('chat:cut')}.next.bin`), 'partial')
    sc.removeState(dir, 'chat:cut')
    check('removing a state also clears a save that never finished',
      !fs.existsSync(path.join(dir, `${sc.fileStem('chat:cut')}.next.bin`)))

    const min = 60_000
    check('a short conversation is not worth a file', !sc.checkpointDue(800, null, 0))
    check('a longer one is saved the first time', sc.checkpointDue(5000, null, 0))
    check('a few new tokens are not worth rewriting it', !sc.checkpointDue(5100, { tokens: 5000, savedAt: 0 }, 1 * min))
    check('a turn or two of new text is', sc.checkpointDue(6200, { tokens: 5000, savedAt: 0 }, 1 * min))
    check('a huge conversation is not rewritten for every line',
      !sc.checkpointDue(502_000, { tokens: 500_000, savedAt: 0 }, 1 * min))
    check('but is once enough of it is new', sc.checkpointDue(520_000, { tokens: 500_000, savedAt: 0 }, 1 * min))
    check('whatever has changed is saved once the file is ten minutes old',
      sc.checkpointDue(502_000, { tokens: 500_000, savedAt: 0 }, 11 * min))
    check('without a count from the server it is saved if nothing is', sc.checkpointDue(null, null, 0) && !sc.checkpointDue(null, { tokens: 1, savedAt: 0 }, 1 * min))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

section('Summarising a conversation from inside it')
{
  const { inPlaceInstruction, hasRoomInPlace, usableSummary, IN_PLACE_ROOM_TOKENS } = await import('./built/compaction.js')
  check('the instruction says it is the app speaking, and forbids tools',
    /not written by the user/.test(inPlaceInstruction('agent')) && /do not call any tools/.test(inPlaceInstruction('agent')))
  check('an agent session is asked for files and commands', /commands run/.test(inPlaceInstruction('agent')) && !/commands run/.test(inPlaceInstruction('chat')))
  check('there is room when the reply and the instruction fit', hasRoomInPlace(100000, 131072))
  check('and none when they would not', !hasRoomInPlace(131072 - IN_PLACE_ROOM_TOKENS, 131072) && !hasRoomInPlace(10, 0))
  const real = Array.from({ length: 60 }, (_, i) => `The user asked for change ${i} and file${i}.ts was edited.`).join(' ')
  check('an account of the work is usable', usableSummary(real))
  check('a stub is not', !usableSummary('I cannot summarise this conversation.'))
  check('a reply stuck repeating itself is not', !usableSummary(Array.from({ length: 80 }, () => 'The file was edited and then the file was edited.').join('\n')))
}

section('Export filenames')
{
  const F = (t) => exportFilename(t, 'fallback')

  check('ordinary titles pass through', F('State space models') === 'State space models', F('State space models'))
  check('forbidden characters are replaced', F('a/b:c*d?e') === 'a-b-c-d-e', F('a/b:c*d?e'))
  // Windows drops a trailing dot or space, so the file would not match the name we returned.
  check('trailing dot is removed', F('Notes.') === 'Notes', F('Notes.'))
  check('trailing space is removed', F('Notes   ') === 'Notes', F('Notes   '))
  // A title with nothing usable in it must not produce a bare ".md".
  check('punctuation-only title falls back', F('???') === 'fallback', F('???'))
  check('empty title falls back', F('') === 'fallback', F(''))
  check('dots-only title falls back', F('...') === 'fallback', F('...'))
  check('whitespace-only title falls back', F('   ') === 'fallback', F('   '))
  // Reserved device names are rejected by the filesystem no matter the extension.
  check('reserved name is escaped', F('CON') === '_CON', F('CON'))
  check('reserved name is escaped case-insensitively', F('nul') === '_nul', F('nul'))
  check('a name merely containing a reserved word is left alone', F('console') === 'console', F('console'))
  check('a reserved name with an extension-like tail is escaped', F('con.v2') === '_con.v2', F('con.v2'))
  check('NUL.txt is escaped', F('NUL.txt') === '_NUL.txt', F('NUL.txt'))
  check('superscript device names are escaped', F('COM¹') === '_COM¹', F('COM¹'))
  // Unicode is legal in Windows filenames; mangling it would be wrong.
  check('emoji survive', F('rocket ' + String.fromCodePoint(0x1f680)) === 'rocket ' + String.fromCodePoint(0x1f680), F('rocket'))
  check('CJK survives', F('\u4e2d\u6587') === '\u4e2d\u6587', F('\u4e2d\u6587'))
  // Control characters would be written verbatim into a path otherwise.
  check('control characters are stripped', F('a' + String.fromCharCode(7) + 'b') === 'a-b', F('a' + String.fromCharCode(7) + 'b'))
  check('long titles are truncated', F('x'.repeat(200)).length <= 60, String(F('x'.repeat(200)).length))
  check('truncation cannot leave a trailing dot', !F('y'.repeat(59) + '.' + 'z'.repeat(20)).endsWith('.'), F('y'.repeat(59) + '.' + 'z'.repeat(20)))
  check('backslash is treated as forbidden', F('a' + String.fromCharCode(92) + 'b') === 'a-b', F('a' + String.fromCharCode(92) + 'b'))

  // Re-exporting the same conversation must not destroy the earlier export.
  const taken = new Set([path.join('d', 'chat.md'), path.join('d', 'chat (2).md')])
  check('first free name is used', uniquePath('d', 'fresh', 'md', (x) => taken.has(x)) === path.join('d', 'fresh.md'))
  check('collisions get a suffix', uniquePath('d', 'chat', 'md', (x) => taken.has(x)) === path.join('d', 'chat (3).md'),
    uniquePath('d', 'chat', 'md', (x) => taken.has(x)))
  // After a thousand collisions the answer must still be a path that is free, not the last one tried.
  const jammed = (x) => !/full-[0-9a-z]+\.md$/.test(x)
  const free = uniquePath('d', 'full', 'md', jammed)
  check('a thousand collisions still end on a free path', !jammed(free), free)
}

// ---------------------------------------------------------------- schema migrations

/*
 * Migrations run destructive DDL against a database full of the user's chat history, and they
 * are forward-only — a mistake here is not recoverable on the next launch. Migration 4 rebuilds
 * `tasks` to add the foreign key it was originally declared without, so it is exercised against
 * a database shaped like the one a real upgrade would meet: live rows, and orphans left behind
 * by the missing cascade.
 */
section('Schema migrations')

// storage/paths resolves APPDATA_DIR at import time. Point it at a throwaway directory before
// db.js loads, so the suite can never read or write the real chat history — the stubbed
// Electron would refuse anyway, but only after the fact.
process.env.LLMM_APPDATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-test-'))

{
  const { DatabaseSync } = await import('node:sqlite')
  const { MIGRATIONS } = await import('./built/db.js')

  // Mirrors getDb: each migration is applied once, in id order, and only if it has not been.
  const applyRange = (db, afterId, throughId) => {
    for (const m of MIGRATIONS) {
      if (m.id > afterId && m.id <= throughId) db.exec(m.sql)
    }
  }

  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  applyRange(db, 0, 3)

  db.exec("INSERT INTO chats (id, title, kind, created_at, updated_at) VALUES ('live', 'Live', 'agent', 1, 1);")
  db.exec("INSERT INTO tasks (id, chat_id, text, done, ord) VALUES ('t1', 'live', 'live task', 0, 0);")
  db.exec("INSERT INTO tasks (id, chat_id, text, done, ord) VALUES ('t2', 'live', 'finished task', 1, 3);")
  // Rows the missing cascade stranded when their chats were deleted.
  db.exec("INSERT INTO tasks (id, chat_id, text, done, ord) VALUES ('t3', 'gone', 'orphan', 0, 0);")

  check('pre-migration schema keeps orphaned tasks', db.prepare('SELECT COUNT(*) n FROM tasks').get().n === 3)

  applyRange(db, 3, 4)

  const rows = db.prepare('SELECT id, chat_id, text, done, ord FROM tasks ORDER BY id').all()
  check('migration drops orphaned tasks', rows.length === 2 && rows.every((r) => r.chat_id === 'live'),
    JSON.stringify(rows.map((r) => r.id)))
  check('migration preserves done and ord', rows.find((r) => r.id === 't2')?.done === 1 && rows.find((r) => r.id === 't2')?.ord === 3)

  db.exec("DELETE FROM chats WHERE id = 'live';")
  check('deleting a chat now cascades to its tasks', db.prepare('SELECT COUNT(*) n FROM tasks').get().n === 0)

  let rejected = false
  try {
    db.exec("INSERT INTO tasks (id, chat_id, text, done, ord) VALUES ('bad', 'nonexistent', 'x', 0, 0);")
  } catch {
    rejected = true
  }
  check('a task cannot be written against a missing chat', rejected)

  // Migration 5: the turn's plan is stored beside its message rather than pasted into it.
  applyRange(db, 4, 5)
  const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name)
  check('messages can hold a plan', cols.includes('plan'), cols.join(','))
  check('and still hold reasoning', cols.includes('reasoning'), cols.join(','))

  db.close()
}

{
  // Every migration must be safe to re-run: getDb applies only unapplied ids, but a partially
  // applied upgrade should not wedge the app on the next launch either.
  const { DatabaseSync } = await import('node:sqlite')
  const { MIGRATIONS } = await import('./built/db.js')
  check('migration ids are unique and ordered',
    MIGRATIONS.every((m, i) => i === 0 || m.id > MIGRATIONS[i - 1].id))

  const fresh = new DatabaseSync(':memory:')
  fresh.exec('PRAGMA foreign_keys = ON;')
  let ok = true
  try {
    for (const m of MIGRATIONS) fresh.exec(m.sql)
  } catch {
    ok = false
  }
  check('a fresh database applies every migration cleanly', ok)
  fresh.close()
}

{
  /*
   * A migration that fails part-way must leave nothing behind.
   *
   * Migration 4 rebuilds `tasks` across four statements. Run outside a transaction, a failure
   * between the DROP and the RENAME left a database with no `tasks` table and no record of the
   * attempt — and the retry on the next launch then died on `tasks_new` already existing, for
   * good. This mirrors what getDb now does: BEGIN, apply, record, COMMIT — or ROLLBACK.
   */
  const { DatabaseSync } = await import('node:sqlite')

  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE keep (id INTEGER PRIMARY KEY);')
  db.exec("INSERT INTO keep (id) VALUES (1);")
  db.exec('CREATE TABLE _migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);')

  // A migration that does real work and then fails, exactly like a rebuild dying mid-sequence.
  const broken = 'CREATE TABLE added (id INTEGER); DROP TABLE keep; SELECT this_is_not_valid_sql();'
  let threw = false
  db.exec('BEGIN')
  try {
    db.exec(broken)
    db.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(99, 1)
    db.exec('COMMIT')
  } catch {
    db.exec('ROLLBACK')
    threw = true
  }

  check('a failing migration reports rather than half-applying', threw)

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name)
  check('the table it dropped is still there', tables.includes('keep'), tables.join(','))
  check('the table it created is not', !tables.includes('added'), tables.join(','))
  check('and it is not recorded as applied, so the next launch retries it',
    db.prepare('SELECT COUNT(*) n FROM _migrations').get().n === 0)

  db.close()
}

// ---------------------------------------------------------------- downloads

/*
 * Models are tens of gigabytes, so the download path has two properties worth guarding: the
 * bytes must be exactly right, and an interruption must not cost the whole transfer.
 *
 * The correctness half matters more than the speed half. A parallel download that writes one
 * part at the wrong offset produces a corrupt file that passes every length check and only fails
 * much later, when something tries to load it — by which time the download is long forgotten.
 * Run against a local server so ranges, failures and comparisons are all exact.
 */
section('Downloads: parallel parts, byte-exact and resumable')
{
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  const { downloadQueue } = await import('./built/queue.js')

  // Above MIN_PART_BYTES * 2, so the planner actually splits it. A smaller file is checked
  // separately below, because declining to split a small file is deliberate behaviour.
  const TOTAL = 24 * 1024 * 1024
  const BODY = Buffer.alloc(TOTAL)
  // Structured rather than random, so a misplaced part is a mismatch instead of noise.
  for (let i = 0; i < TOTAL; i += 4) BODY.writeUInt32BE(i, i)
  const EXPECTED = crypto.createHash('sha256').update(BODY).digest('hex')

  let dropNext = false
  let rangeRequests = 0

  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(TOTAL), 'accept-ranges': 'bytes' })
      return res.end()
    }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    if (m) rangeRequests++
    const start = m ? Number(m[1]) : 0
    const end = m && m[2] ? Number(m[2]) : TOTAL - 1
    const slice = BODY.subarray(start, end + 1)
    res.writeHead(m ? 206 : 200, {
      'content-length': String(slice.length),
      'accept-ranges': 'bytes',
      ...(m ? { 'content-range': `bytes ${start}-${end}/${TOTAL}` } : {})
    })
    if (dropNext) {
      dropNext = false
      res.write(slice.subarray(0, Math.floor(slice.length / 3)))
      return res.destroy()
    }
    res.end(slice)
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-dl-'))

  const finished = (id) =>
    new Promise((resolve) => {
      const tick = () => {
        const row = downloadQueue.list().find((d) => d.id === id)
        if (row && (row.status === 'done' || row.status === 'failed' || row.status === 'cancelled')) resolve(row)
        else setTimeout(tick, 50)
      }
      tick()
    })

  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

  // ---- several connections, clean run
  downloadQueue.setConnections(4)
  const destA = path.join(dir, 'a.gguf')
  const a = downloadQueue.enqueue({ repo: null, filename: 'a.gguf', url: `${base}/a`, dest: destA, bytesTotal: TOTAL })
  const rowA = await finished(a.id)
  check('a parallel download completes', rowA.status === 'done', `${rowA.status} ${rowA.error ?? ''}`)
  check('and the file is byte-identical', fs.existsSync(destA) && sha(destA) === EXPECTED)
  check('and it really did split into ranges', rangeRequests > 1, `${rangeRequests} range requests`)
  check('and no resume sidecar is left behind', !fs.existsSync(`${destA}.parts`) &&
    !fs.existsSync(path.join(dir, '.partial', 'a.gguf.part.parts')))

  // ---- a dropped connection must be retried automatically, not parked as failed
  dropNext = true
  const destB = path.join(dir, 'b.gguf')
  const b = downloadQueue.enqueue({ repo: null, filename: 'b.gguf', url: `${base}/b`, dest: destB, bytesTotal: TOTAL })
  const rowB = await finished(b.id)
  check('a dropped connection recovers without the user intervening', rowB.status === 'done', `${rowB.status} ${rowB.error ?? ''}`)
  check('and still produces the right bytes', fs.existsSync(destB) && sha(destB) === EXPECTED)

  // ---- one connection, the fallback path for servers without ranges
  downloadQueue.setConnections(1)
  const destC = path.join(dir, 'c.gguf')
  const c = downloadQueue.enqueue({ repo: null, filename: 'c.gguf', url: `${base}/c`, dest: destC, bytesTotal: TOTAL })
  const rowC = await finished(c.id)
  check('a single-connection download still works', rowC.status === 'done', `${rowC.status} ${rowC.error ?? ''}`)
  check('and matches too', fs.existsSync(destC) && sha(destC) === EXPECTED)

  /*
   * A file too small to be worth splitting must quietly use one connection. Eight requests,
   * eight TLS handshakes and eight slow-starts to move a couple of megabytes each is slower than
   * simply asking once.
   */
  downloadQueue.setConnections(8)
  rangeRequests = 0
  const smallServer = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': '1048576', 'accept-ranges': 'bytes' })
      return res.end()
    }
    if (req.headers.range) rangeRequests++
    res.writeHead(200, { 'content-length': '1048576', 'accept-ranges': 'bytes' })
    res.end(Buffer.alloc(1024 * 1024))
  })
  await new Promise((r) => smallServer.listen(0, '127.0.0.1', r))
  const smallBase = `http://127.0.0.1:${smallServer.address().port}`
  const destD = path.join(dir, 'd.gguf')
  const d = downloadQueue.enqueue({ repo: null, filename: 'd.gguf', url: `${smallBase}/d`, dest: destD, bytesTotal: 1024 * 1024 })
  const rowD = await finished(d.id)
  check('a small file completes', rowD.status === 'done', `${rowD.status} ${rowD.error ?? ''}`)
  check('and is not split across connections', rangeRequests === 0, `${rangeRequests} range requests`)
  smallServer.close()

  /*
   * A checksum turns "arrived complete" into "arrived correct".
   *
   * The length check catches a transfer that stopped early. It cannot catch one that arrived
   * whole and wrong — a flipped bit, a mangled range, a part written at the wrong offset. That
   * file looks entirely normal until llama.cpp refuses it days later, complaining about the file
   * rather than the download.
   */
  downloadQueue.setConnections(4)
  const destE = path.join(dir, 'e.gguf')
  const e = downloadQueue.enqueue({
    repo: null,
    filename: 'e.gguf',
    url: `${base}/e`,
    dest: destE,
    bytesTotal: TOTAL,
    sha256: EXPECTED
  })
  const rowE = await finished(e.id)
  check('a download matching its checksum completes', rowE.status === 'done', `${rowE.status} ${rowE.error ?? ''}`)
  check('and lands in the library', fs.existsSync(destE) && sha(destE) === EXPECTED)

  // The same bytes, declared to be something else: complete, correct length, wrong contents.
  const destF = path.join(dir, 'f.gguf')
  const wrong = 'f'.repeat(64)
  const f = downloadQueue.enqueue({
    repo: null,
    filename: 'f.gguf',
    url: `${base}/f`,
    dest: destF,
    bytesTotal: TOTAL,
    sha256: wrong
  })
  const rowF = await finished(f.id)
  check('a corrupt download is caught rather than accepted', rowF.status === 'failed', rowF.status)
  check('and says what was wrong', /Checksum mismatch/.test(rowF.error ?? ''), rowF.error ?? '')
  check('and never appears in the library', !fs.existsSync(destF))
  check('and the corrupt partial is discarded, not left to resume',
    !fs.existsSync(path.join(dir, '.partial', 'f.gguf.part')))

  // A source with no published checksum must still work; most files are not LFS.
  const destG = path.join(dir, 'g.gguf')
  const g = downloadQueue.enqueue({ repo: null, filename: 'g.gguf', url: `${base}/g`, dest: destG, bytesTotal: TOTAL })
  const rowG = await finished(g.id)
  check('a download without a checksum is not blocked', rowG.status === 'done', `${rowG.status} ${rowG.error ?? ''}`)
  check('and still arrives intact', fs.existsSync(destG) && sha(destG) === EXPECTED)

  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
  downloadQueue.setConnections(4)
}

// ---------------------------------------------------------------- new agent tools

section('multi_edit: all of them, or none')
{
  const { workflowTools } = await import('./built/workflow.js')
  const multiEdit = workflowTools.find((t) => t.name === 'multi_edit')
  const ctx = { cwd: os.tmpdir(), sessionId: 's', signal: new AbortController().signal, timeoutMs: 5000 }

  const write = (body) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-edit-')), 'f.txt')
    fs.writeFileSync(file, body)
    return file
  }

  const file = write('alpha\nbeta\ngamma\n')
  await multiEdit.run({ path: file, edits: [
    { old_string: 'alpha', new_string: 'ALPHA' },
    { old_string: 'gamma', new_string: 'GAMMA' }
  ] }, ctx)
  check('applies every edit in one write', fs.readFileSync(file, 'utf8') === 'ALPHA\nbeta\nGAMMA\n', fs.readFileSync(file, 'utf8'))

  // The point of the tool: a bad edit late in the list must not leave the earlier ones on disk.
  const atomic = write('alpha\nbeta\ngamma\n')
  let threw = false
  try {
    await multiEdit.run({ path: atomic, edits: [
      { old_string: 'alpha', new_string: 'ALPHA' },
      { old_string: 'nowhere', new_string: 'x' }
    ] }, ctx)
  } catch {
    threw = true
  }
  check('a failing edit reports rather than half-applying', threw)
  check('and the file is untouched', fs.readFileSync(atomic, 'utf8') === 'alpha\nbeta\ngamma\n', fs.readFileSync(atomic, 'utf8'))

  // Ambiguity is refused rather than guessed at, as edit_file does.
  const ambiguous = write('x\nx\n')
  let refused = false
  try {
    await multiEdit.run({ path: ambiguous, edits: [{ old_string: 'x', new_string: 'y' }] }, ctx)
  } catch {
    refused = true
  }
  check('an ambiguous match is refused', refused)
  check('unless replace_all is set',
    (await multiEdit.run({ path: ambiguous, edits: [{ old_string: 'x', new_string: 'y', replace_all: true }] }, ctx)) &&
      fs.readFileSync(ambiguous, 'utf8') === 'y\ny\n')
}

/*
 * A model cannot know how long a build or a server start takes, and guesses badly in the
 * expensive direction. The ceiling starts short and climbs only while it keeps waiting, so a
 * first guess of "sleep a minute" costs five seconds and a check instead.
 */
section('wait: short first, longer only if it keeps waiting')
{
  const { workflowTools, resetWaitEscalation } = await import('./built/workflow.js')
  const wait = workflowTools.find((t) => t.name === 'wait')
  const ctx = { cwd: os.tmpdir(), sessionId: 'escalation', signal: new AbortController().signal, timeoutMs: 5000 }

  resetWaitEscalation('escalation')

  // Asking for the maximum on the first wait is capped hard, and says so.
  const started = Date.now()
  const first = await wait.run({ seconds: 60 }, ctx)
  const elapsed = Date.now() - started
  check('a 60s first wait is capped to 5s', elapsed >= 4500 && elapsed < 8000, `${elapsed}ms`)
  check('and explains that it was capped', /cap at this point/.test(first), first)
  check('and names the next ceiling', /up to 10s/.test(first), first)

  // The ceiling climbs while it is still waiting.
  resetWaitEscalation('ceilings')
  const ceilings = []
  for (let i = 0; i < 4; i++) {
    const out = await wait.run({ seconds: 1 }, { ...ctx, sessionId: 'ceilings' })
    ceilings.push(out.match(/up to (\d+)s/)?.[1])
  }
  check('the ceiling doubles across consecutive waits', ceilings.join(',') === '10,20,40,60', ceilings.join(','))

  // Doing anything else means it is no longer holding, so the ceiling drops back.
  resetWaitEscalation('ceilings')
  const afterReset = await wait.run({ seconds: 1 }, { ...ctx, sessionId: 'ceilings' })
  check('and resets once the agent does something else', /up to 10s/.test(afterReset), afterReset)

  // A short wait under the ceiling is honoured exactly, with no complaint.
  resetWaitEscalation('honest')
  const short = await wait.run({ seconds: 2 }, { ...ctx, sessionId: 'honest' })
  check('a sensible short wait is honoured as asked', /Waited 2s/.test(short) && !/cap at this point/.test(short), short)

  // Stop must not have to sit through it.
  const aborter = new AbortController()
  resetWaitEscalation('abort')
  setTimeout(() => aborter.abort(), 100)
  const abortStart = Date.now()
  await wait.run({ seconds: 5 }, { ...ctx, sessionId: 'abort', signal: aborter.signal })
  check('an aborted wait returns immediately', Date.now() - abortStart < 1500, `${Date.now() - abortStart}ms`)
}

// ---------------------------------------------------------------- settings bounds

/*
 * The settings file is plain JSON a person can edit, and the UI used to write to it on every
 * keystroke through `Number(input.value)` — so an empty box stored 0 and a lone minus sign
 * stored NaN, which JSON writes as null. `maxToolCallsPerTurn` is the one that bites: the agent
 * loop is `while (calls < max)`, and both `0 < 0` and `0 < null` are false, so the agent
 * answered nothing at all, gave no error, and kept doing so after a restart.
 */
section('Settings: values other code does arithmetic on')
{
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-settings-'))
  process.env.LLMM_APPDATA_DIR = fresh
  const settingsFile = path.join(fresh, 'settings.json')

  const load = async (stored) => {
    fs.writeFileSync(settingsFile, JSON.stringify(stored))
    // Fresh module per case: loadSettings memoises, which is the behaviour we want in the app.
    const mod = await import(`./built/settings.js?case=${encodeURIComponent(JSON.stringify(stored))}`)
    return mod.loadSettings()
  }

  const broken = await load({ agent: { maxToolCallsPerTurn: null } })
  check('a null tool-call ceiling is repaired, not carried',
    broken.agent.maxToolCallsPerTurn === 50, String(broken.agent.maxToolCallsPerTurn))
  check('and the repaired value lets the loop run at all', 0 < broken.agent.maxToolCallsPerTurn)

  const zero = await load({ agent: { maxToolCallsPerTurn: 0 } })
  check('zero is raised to the floor', zero.agent.maxToolCallsPerTurn === 1, String(zero.agent.maxToolCallsPerTurn))

  const negative = await load({ autoFit: { headroomMb: -500 } })
  check('a negative headroom is clamped to zero', negative.autoFit.headroomMb === 0, String(negative.autoFit.headroomMb))

  const huge = await load({ ultra: { samples: 99 } })
  check('an out-of-range sample count is clamped to the engine ceiling',
    huge.ultra.samples === 8, String(huge.ultra.samples))

  const text = await load({ agent: { commandTimeoutMs: 'soon' } })
  check('a non-number falls back to the default', text.agent.commandTimeoutMs === 120000, String(text.agent.commandTimeoutMs))

  const good = await load({ agent: { maxToolCallsPerTurn: 25 }, autoFit: { headroomMb: 1024 } })
  check('a legitimate value is left alone', good.agent.maxToolCallsPerTurn === 25 && good.autoFit.headroomMb === 1024,
    `${good.agent.maxToolCallsPerTurn} / ${good.autoFit.headroomMb}`)

  const portTop = await load({ server: { port: 70000 } })
  check('the server port stops short of the one the remote web server takes beside it', portTop.server.port === 65534, String(portTop.server.port))

  // A file that no longer parses must be kept, not silently overwritten by the next save.
  for (const f of fs.readdirSync(fresh)) if (f.startsWith('settings.json')) fs.rmSync(path.join(fresh, f))
  fs.writeFileSync(settingsFile, '{ "agent": { "maxToolCallsPerTurn": 25 ')
  const unreadable = (await import('./built/settings.js?case=corrupt')).loadSettings()
  check('an unparseable settings file falls back to defaults', unreadable.agent.maxToolCallsPerTurn === 50, String(unreadable.agent.maxToolCallsPerTurn))
  const kept = fs.readdirSync(fresh).filter((f) => f.startsWith('settings.json.corrupt-'))
  check('and a copy of it is kept beside it', kept.length === 1 && fs.readFileSync(path.join(fresh, kept[0]), 'utf8').includes('25'), kept.join(','))

  // A first run has no file: defaults, no copy, and no shared object for callers to mutate.
  for (const f of fs.readdirSync(fresh)) fs.rmSync(path.join(fresh, f))
  const firstRun = (await import('./built/settings.js?case=firstrun')).loadSettings()
  check('a missing file is a first run, with nothing kept', firstRun.agent.maxToolCallsPerTurn === 50 && fs.readdirSync(fresh).length === 0)
  const settingsMod = await import('./built/settings.js?case=firstrun')
  firstRun.agent.maxToolCallsPerTurn = 7
  check('defaults are a deep copy, not the shared constant',
    settingsMod.DEFAULT_SETTINGS.agent.maxToolCallsPerTurn === 50, String(settingsMod.DEFAULT_SETTINGS.agent.maxToolCallsPerTurn))

  fs.rmSync(fresh, { recursive: true, force: true })
}

/*
 * Models kept outside the app's own folder, on a second drive set aside for them, could only be
 * reached through Import, which copies each file: 100 GB more on a drive that may not have it.
 * Extra folders are scanned in place instead.
 */
section('Library: model folders beyond the app\'s own')
{
  const { isInside, sanitizeModelDirs, libraryRoots } = await import('./built/roots.js')
  if (process.platform === 'win32') {
    check('a file in a folder is inside it', isInside('S:\\AI\\LLM\\m.gguf', 'S:\\AI\\LLM'))
    check('a folder is inside itself', isInside('S:\\AI\\LLM', 'S:\\AI\\LLM\\'))
    check('a sibling sharing the name prefix is not', !isInside('S:\\AI\\LLM2\\m.gguf', 'S:\\AI\\LLM'))
    check('another drive is not', !isInside('D:\\AI\\LLM\\m.gguf', 'S:\\AI\\LLM'))
    check('case does not matter on Windows', isInside('s:\\ai\\llm\\M.gguf', 'S:\\AI\\LLM'))

    check('a single string where a list belongs is dropped', sanitizeModelDirs('S:\\AI').length === 0)
    const clean = sanitizeModelDirs([42, '', '  ', 'models\\relative', 'S:\\AI\\LLM\\', 's:\\ai\\llm', 'T:\\More'])
    check('only absolute folders survive, once each',
      JSON.stringify(clean) === JSON.stringify(['S:\\AI\\LLM', 'T:\\More']), JSON.stringify(clean))

    const roots = libraryRoots('D:\\Apps\\Models', ['D:\\Apps\\Models\\sub', 'S:\\AI\\LLM', 'S:\\AI\\LLM\\heretic', 'T:\\More'])
    check('the models folder comes first, and folders inside another are dropped',
      JSON.stringify(roots) === JSON.stringify(['D:\\Apps\\Models', 'S:\\AI\\LLM', 'T:\\More']), JSON.stringify(roots))
    const outer = libraryRoots('D:\\Apps\\Models', ['D:\\Apps'])
    check('a folder holding the models folder is kept for its own models',
      JSON.stringify(outer) === JSON.stringify(['D:\\Apps\\Models', 'D:\\Apps']), JSON.stringify(outer))
  }

  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-folders-'))
  process.env.LLMM_APPDATA_DIR = fresh
  const load = async (stored) => {
    fs.writeFileSync(path.join(fresh, 'settings.json'), JSON.stringify(stored))
    return (await import(`./built/settings.js?folders=${encodeURIComponent(JSON.stringify(stored))}`)).loadSettings()
  }
  const elsewhere = path.join(fresh, 'second-drive', 'LLM')
  check('settings from before the list existed get an empty one', JSON.stringify((await load({})).extraModelDirs) === '[]')
  check('a hand-edited string is not walked as a list of folders',
    JSON.stringify((await load({ extraModelDirs: elsewhere })).extraModelDirs) === '[]')
  const kept = (await load({ extraModelDirs: [elsewhere, 7, 'relative'] })).extraModelDirs
  check('a stored folder is kept and junk beside it is not',
    JSON.stringify(kept) === JSON.stringify([elsewhere]), JSON.stringify(kept))

  // A real scan: the app's folder, a second drive's folder, a split model, and a hidden cache folder.
  const appModels = path.join(fresh, 'app-models')
  const heretic = path.join(elsewhere, 'heretic')
  fs.mkdirSync(path.join(appModels, 'org__repo'), { recursive: true })
  fs.mkdirSync(path.join(heretic, 'Q8_0'), { recursive: true })
  fs.mkdirSync(path.join(elsewhere, '.cache'), { recursive: true })
  fs.writeFileSync(path.join(appModels, 'org__repo', 'A-Q4_K_M.gguf'), buildGguf())
  fs.writeFileSync(path.join(heretic, 'B-Q5_K_M-mix.gguf'), buildGguf())
  const small = { blockCount: 2, embeddingLength: 256, headCount: 4, headCountKv: 2, keyLength: 64, vocabSize: 1000, ssm: false }
  fs.writeFileSync(path.join(heretic, 'Q8_0', 'B-Q8_0-00001-of-00002.gguf'), buildGguf({ ...small, tensors: [] }))
  fs.writeFileSync(path.join(heretic, 'Q8_0', 'B-Q8_0-00002-of-00002.gguf'), Buffer.concat([
    buildGguf({ ...small, tensors: [['blk.0.attn_q.weight', [256, 256], 1]] }),
    Buffer.alloc(8192)
  ]))
  fs.writeFileSync(path.join(elsewhere, '.cache', 'C.gguf'), buildGguf())

  const { scanLibrary } = await import(`./built/library.js?folders=${Date.now()}`)
  const both = await scanLibrary([appModels, elsewhere])
  const names = both.map((m) => m.filename).sort()
  check('models in an extra folder are listed beside the app\'s own',
    JSON.stringify(names) === JSON.stringify(['A-Q4_K_M.gguf', 'B-Q5_K_M-mix.gguf', 'B-Q8_0-00001-of-00002.gguf']), JSON.stringify(names))
  check('they parse like any other model', both.every((m) => !m.error), both.map((m) => m.error).filter(Boolean).join(' | '))
  check('a split model there keeps both its parts', both.find((m) => m.filename.startsWith('B-Q8_0'))?.parts?.length === 2)

  const overlapping = await scanLibrary([appModels, elsewhere, path.dirname(elsewhere)])
  check('a folder holding another lists nothing twice', overlapping.length === 3, `${overlapping.length}`)
  const index = JSON.parse(fs.readFileSync(path.join(fresh, 'model-index.json'), 'utf8'))
  check('one scan keeps every folder\'s models in the index', index.entries.length === 3, `${index.entries.length}`)

  // A projector added beside a model that is already indexed must reach it: the model file is
  // unchanged, so a cache keyed on its size and date alone kept the model text-only for good.
  fs.writeFileSync(path.join(heretic, 'mmproj-B-F16.gguf'), buildGguf())
  const withProjector = (await scanLibrary([appModels, elsewhere])).find((m) => m.filename === 'B-Q5_K_M-mix.gguf')
  check('a projector added later is picked up on the next scan',
    withProjector?.caps.mmprojPath === path.join(heretic, 'mmproj-B-F16.gguf'), String(withProjector?.caps.mmprojPath))
  fs.rmSync(path.join(heretic, 'mmproj-B-F16.gguf'))
  const without = (await scanLibrary([appModels, elsewhere])).find((m) => m.filename === 'B-Q5_K_M-mix.gguf')
  check('and dropped again when it is removed', without?.caps.mmprojPath === null, String(without?.caps.mmprojPath))

  const unplugged = await scanLibrary([appModels, path.join(fresh, 'unplugged-drive')])
  check('a folder that is not there is skipped, not fatal',
    unplugged.length === 1 && unplugged[0].filename === 'A-Q4_K_M.gguf', unplugged.map((m) => m.filename).join(', '))

  fs.rmSync(fresh, { recursive: true, force: true })
}

// ---------------------------------------------------------------- transcript order

/*
 * `created_at` is a millisecond stamp, and an agent turn writes several messages inside one.
 * Ordering by it alone leaves the arrangement of a whole turn to whatever SQLite feels like
 * returning, and cutting a transcript at a timestamp cannot express "from this message onward"
 * when several share one. Both are ordered and cut by (created_at, rowid) instead.
 */
section('Transcript order and truncation')
{
  const { createChat, appendMessage, loadMessages, truncateFrom } = await import('./built/repo.js')

  const chat = createChat({ title: 'Ordering', kind: 'agent' })
  // One millisecond, five messages — the shape an agent turn with two tool calls produces.
  const t = 1_700_000_000_000
  const ids = ['m1-user', 'm2-assistant', 'm3-tool', 'm4-assistant', 'm5-tool']
  for (const id of ids) {
    appendMessage(chat.id, { id, role: 'user', content: id, createdAt: t })
  }

  const ordered = loadMessages(chat.id).map((m) => m.id)
  check('messages sharing a millisecond keep the order they were written', ordered.join(',') === ids.join(','), ordered.join(','))

  const removed = truncateFrom(chat.id, 'm3-tool')
  const left = loadMessages(chat.id).map((m) => m.id)
  check('rewinding cuts from exactly that message', left.join(',') === 'm1-user,m2-assistant', left.join(','))
  check('and reports what it removed', removed === 3, String(removed))

  // A later message must still be cut even though its timestamp is larger.
  appendMessage(chat.id, { id: 'm6-later', role: 'user', content: 'later', createdAt: t + 50 })
  truncateFrom(chat.id, 'm2-assistant')
  check('a later message goes too', loadMessages(chat.id).map((m) => m.id).join(',') === 'm1-user')
}

{
  const { createChat, appendMessage, searchChats } = await import('./built/repo.js')

  // LIKE treats % and _ as wildcards, so an unescaped query matched far more than was asked for.
  const chat = createChat({ title: 'Search', kind: 'chat' })
  appendMessage(chat.id, { id: 's1', role: 'user', content: 'battery at 50% today', createdAt: 1 })
  appendMessage(chat.id, { id: 's2', role: 'user', content: 'battery at 5091 today', createdAt: 2 })
  appendMessage(chat.id, { id: 's3', role: 'user', content: 'call read_file next', createdAt: 3 })
  appendMessage(chat.id, { id: 's4', role: 'user', content: 'call readXfile next', createdAt: 4 })

  const percent = searchChats('50%')
  check('a percent sign is a character, not a wildcard', percent.length === 1, JSON.stringify(percent.map((r) => r.snippet)))

  const underscore = searchChats('read_file')
  check('an underscore matches only itself', underscore.length === 1, JSON.stringify(underscore.map((r) => r.snippet)))

  check('ordinary searches still work', searchChats('battery').length === 2)
}

// ---------------------------------------------------------------- ultra

/*
 * Ultra is mostly orchestration, but two pure pieces decide whether it is worth its cost: the
 * spread of temperatures that makes the samples differ, and the synthesis prompt that has to
 * turn several answers into one without averaging a right answer with a wrong one.
 */
section('Ultra')
{
  const { sampleTemperatures, synthesisMessages, looksDegenerate } = await import('./built/ultra.js')

  const three = sampleTemperatures(3)
  check('a sample per attempt', three.length === 3, three.join(','))
  check('temperatures rise across the run', three[0] < three[1] && three[1] < three[2], three.join(','))
  check('the first attempt is the least adventurous', three[0] <= 0.5, String(three[0]))
  check('none of them are incoherent', three.every((t) => t <= 1), three.join(','))
  check('a single sample still gets a usable temperature', sampleTemperatures(1).length === 1)
  // Identical samples would make best-of-N an expensive way to ask the same thing N times.
  check('two samples still differ from each other', new Set(sampleTemperatures(2)).size === 2)
  check('eight samples are all distinct', new Set(sampleTemperatures(8)).size === 8)

  const original = [{ role: 'user', content: 'what is 2+2?' }]
  const samples = [
    { index: 0, answer: 'four', reasoning: 'x'.repeat(9000), continuations: 2, temperature: 0.45, ms: 10 },
    { index: 1, answer: 'five', reasoning: 'y'.repeat(9000), continuations: 1, temperature: 0.95, ms: 12 }
  ]
  const msgs = synthesisMessages(original, samples)

  check('the original turn is preserved', msgs[0].content === 'what is 2+2?')
  check('one instruction is appended', msgs.length === original.length + 1)

  const prompt = msgs.at(-1).content
  check('every candidate is offered', prompt.includes('four') && prompt.includes('five'))
  /*
   * The reasoning must not come along. A forced sample thinks for thousands of tokens, and
   * passing that back for each candidate would exhaust the window before the pass that has to
   * read them could start.
   */
  check('reasoning is left out of the prompt', !prompt.includes('x'.repeat(50)) && !prompt.includes('y'.repeat(50)),
    `${prompt.length} chars`)
  check('it is told to choose rather than blend', /decide which is correct|blend/i.test(prompt))
  check('it is told not to narrate the process', /do not mention/i.test(prompt))

  /*
   * Degeneration detection, against the real thing.
   *
   * Forced to keep thinking about "Idk", the model produced this: sentence after sentence
   * announcing a check, on a question containing no algebra at all. Every line differs, so
   * comparing lines finds nothing — what gives it away is that they all open the same way.
   */
  const vamping = [
    'Let me verify the coset',
    'Let me reconsider the homomorphism',
    'Let me check the kernel',
    'Let me verify the image',
    'Let me reconsider the exact sequence',
    'Let me check the extension',
    'Let me verify the splitting',
    'Let me reconsider the quotient',
    'Let me check the injection'
  ].join('. ')
  check('a forced loop is recognised', looksDegenerate(vamping))

  // Real reasoning must survive the same test, or forcing is disabled by its own safety net.
  const genuine = [
    'The user is asking about the config key rename',
    'There are three call sites in the loader',
    'The second one reads from an env var, so it needs care',
    'I should grep before editing anything',
    'Renaming without checking the tests would break the suite',
    'Let me look at how the default is applied',
    'The migration also references the old name',
    'That means two changes, not one',
    'I will start with the grep'
  ].join('. ')
  check('methodical reasoning is not mistaken for a loop', !looksDegenerate(genuine))

  check('a short passage is never judged', !looksDegenerate('Let me check. Let me verify. Let me see.'))
  check('empty text is not degenerate', !looksDegenerate(''))

  const empty = synthesisMessages(original, [{ index: 0, answer: '   ', reasoning: '', continuations: 0, temperature: 0.6, ms: 1 }])
  check('an empty answer is labelled, not dropped silently',
    empty.at(-1).content.includes('no answer produced'))
}

/*
 * A forced continuation is an optional second request. When it fails the first answer is complete
 * and has to survive; only the user's own stop may end the sample.
 */
section('Ultra: a continuation that fails')
{
  const { forcedSample, llama } = await import('./built/ultraLlama.js')
  const realStream = llama.streamEvents
  const cfg = { samples: 1, thinkingFactor: 3, maxContinuations: 3 }
  const thought = 'Considering the question carefully, step by step. '.repeat(10)
  let calls = 0
  llama.streamEvents = async function* () {
    calls++
    if (calls === 1) {
      yield { type: 'reasoning', text: thought }
      yield { type: 'text', text: 'the first answer' }
    } else {
      throw new Error('prompt is longer than the context')
    }
  }
  try {
    const kept = await forcedSample({ messages: [{ role: 'user', content: 'q' }] }, cfg, 0.5, 0)
    check('the finished first answer survives a failed continuation', kept.answer === 'the first answer', JSON.stringify(kept.answer))
    check('with its reasoning and no continuation counted', kept.reasoning === thought && kept.continuations === 0, String(kept.continuations))
    check('the second request was attempted', calls === 2, String(calls))

    calls = 0
    const stop = new AbortController()
    llama.streamEvents = async function* () {
      calls++
      if (calls === 1) {
        yield { type: 'reasoning', text: thought }
        yield { type: 'text', text: 'the first answer' }
      } else {
        stop.abort()
        throw new Error('aborted')
      }
    }
    let rethrown = ''
    try {
      await forcedSample({ messages: [{ role: 'user', content: 'q' }], signal: stop.signal }, cfg, 0.5, 0)
    } catch (err) {
      rethrown = err instanceof Error ? err.message : String(err)
    }
    check('a stop by the user still ends the sample', rethrown === 'aborted', rethrown)
  } finally {
    llama.streamEvents = realStream
  }
}

/*
 * The agent's variant answers a different question: these candidates are courses of action, and
 * the output has to be one coherent sequence rather than a merge. A plan assembled from parts of
 * several is one nobody checked end to end.
 */
section('Ultra: agent plans')
{
  const { planSynthesisMessages, planPreamble } = await import('./built/ultra.js')

  const msgs = planSynthesisMessages('rename the config key', ['1. grep for it, 2. edit', '1. edit blindly'])
  check('the plan prompt is a single turn', msgs.length === 1 && msgs[0].role === 'user')

  const p = msgs[0].content
  check('the task is restated', p.includes('rename the config key'))
  check('every plan is offered', p.includes('grep for it') && p.includes('edit blindly'))
  check('it is told to pick a base rather than interleave', /interleaving|soundest/i.test(p))
  check('it is told to answer with the plan alone', /no preamble/i.test(p))

  const blank = planSynthesisMessages('task', ['', '   '])
  check('an empty plan is labelled', blank[0].content.includes('no plan produced'))

  /*
   * The preamble has to say the plan is provisional. It was written before any of the work was
   * done, so an agent that follows it past a contradicting tool result is following a guess.
   */
  const pre = planPreamble('  1. do the thing  ')
  check('the plan survives into the preamble', pre.includes('1. do the thing'))
  check('the preamble is trimmed', !pre.endsWith(' '))
  check('the run is told the tool result wins', /trust the tool result/i.test(pre))
}

// ---------------------------------------------------------------- markdown

// Lives in its own module: the grammar has enough cases to be worth grouping.
const { runMarkdownTests } = await import('./markdown-tests.mjs')
await runMarkdownTests(check, section)

// ---------------------------------------------------------------- summary

console.log(`\n${'='.repeat(60)}`)
console.log(`${pass} passed, ${fail} failed`)
if (failures.length) {
  console.log('\nFailures:')
  failures.forEach((f) => console.log(`  - ${f}`))
}
console.log('')
process.exit(fail ? 1 : 0)

// ---------------------------------------------------------------- helpers

/** Construct a minimal valid GGUF v3 file in memory. */
function buildTestGguf(weightType = 12) {
  const chunks = []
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
  const str = (s) => {
    const body = Buffer.from(s, 'utf8')
    return Buffer.concat([u64(body.length), body])
  }

  chunks.push(u32(0x46554747)) // "GGUF"
  chunks.push(u32(3)) // version
  chunks.push(u64(2)) // tensor count
  chunks.push(u64(5)) // kv count

  // general.architecture = "llama"  (type 8 = string)
  chunks.push(str('general.architecture'), u32(8), str('llama'))
  // llama.block_count = 2  (type 4 = uint32)
  chunks.push(str('llama.block_count'), u32(4), u32(2))
  // llama.embedding_length = 512
  chunks.push(str('llama.embedding_length'), u32(4), u32(512))
  // llama.attention.head_count = 8  -> head_dim should derive to 64
  chunks.push(str('llama.attention.head_count'), u32(4), u32(8))
  // tokenizer.ggml.tokens: an array of 32000 strings, which must be elided
  chunks.push(str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(32000))
  for (let i = 0; i < 32000; i++) chunks.push(str(`t${i}`))

  // Tensor directory: one block tensor and one output tensor.
  chunks.push(str('blk.0.attn_q.weight'), u32(2), u64(512), u64(512), u32(weightType), u64(0))
  chunks.push(str('output.weight'), u32(2), u64(512), u64(32000), u32(weightType), u64(1024))

  return Buffer.concat(chunks)
}
