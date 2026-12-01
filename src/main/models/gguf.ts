/**
 * GGUF metadata reader.
 *
 * Parses the header, metadata key/value block and tensor directory of a .gguf file
 * without loading tensor data. Large arrays (notably `tokenizer.ggml.tokens`, which can
 * hold 100k+ strings) are walked but not retained, so parsing a 40 GB model reads only
 * a few megabytes.
 *
 * Format reference: magic "GGUF", u32 version, u64 tensor_count, u64 kv_count,
 * then kv pairs, then tensor infos, then padding to `general.alignment`, then data.
 */

import { open, stat, FileHandle } from 'node:fs/promises'
import type { GgufMetadata, GgufTensorInfo, GgufValue, ModelArchInfo } from '@shared/types'

const GGUF_MAGIC = 0x46554747 // "GGUF" little-endian

enum GgufType {
  UINT8 = 0,
  INT8 = 1,
  UINT16 = 2,
  INT16 = 3,
  UINT32 = 4,
  INT32 = 5,
  FLOAT32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  UINT64 = 10,
  INT64 = 11,
  FLOAT64 = 12
}

/** Keys whose array values are huge and never needed; walked and discarded. */
const ELIDE_ARRAY_KEYS = new Set([
  'tokenizer.ggml.tokens',
  'tokenizer.ggml.scores',
  'tokenizer.ggml.token_type',
  'tokenizer.ggml.merges'
])

/** [blockSize, bytesPerBlock] for each ggml tensor type. */
const GGML_TYPE_TRAITS: Record<number, [number, number]> = {
  0: [1, 4], // F32
  1: [1, 2], // F16
  2: [32, 18], // Q4_0
  3: [32, 20], // Q4_1
  6: [32, 22], // Q5_0
  7: [32, 24], // Q5_1
  8: [32, 34], // Q8_0
  9: [32, 36], // Q8_1
  10: [256, 84], // Q2_K
  11: [256, 110], // Q3_K
  12: [256, 144], // Q4_K
  13: [256, 176], // Q5_K
  14: [256, 210], // Q6_K
  15: [256, 292], // Q8_K
  16: [256, 66], // IQ2_XXS
  17: [256, 74], // IQ2_XS
  18: [256, 98], // IQ3_XXS
  19: [256, 50], // IQ1_S
  20: [32, 18], // IQ4_NL
  21: [256, 110], // IQ3_S
  22: [256, 82], // IQ2_S
  23: [256, 136], // IQ4_XS
  24: [1, 1], // I8
  25: [1, 2], // I16
  26: [1, 4], // I32
  27: [1, 8], // I64
  28: [1, 8], // F64
  29: [256, 56], // IQ1_M
  30: [1, 2], // BF16
  // Newer types, sizes from ggml-common.h in b10900. A missing one was counted at a byte per
  // element, and the file-size reconcile then shrank every correctly sized tensor to compensate.
  34: [256, 54], // TQ1_0
  35: [256, 66], // TQ2_0
  39: [32, 17], // MXFP4
  40: [64, 36], // NVFP4
  41: [128, 18], // Q1_0
  42: [64, 18] // Q2_0
}

const GGML_TYPE_NAMES: Record<number, string> = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 6: 'Q5_0', 7: 'Q5_1', 8: 'Q8_0', 9: 'Q8_1',
  10: 'Q2_K', 11: 'Q3_K', 12: 'Q4_K', 13: 'Q5_K', 14: 'Q6_K', 15: 'Q8_K', 16: 'IQ2_XXS',
  17: 'IQ2_XS', 18: 'IQ3_XXS', 19: 'IQ1_S', 20: 'IQ4_NL', 21: 'IQ3_S', 22: 'IQ2_S',
  23: 'IQ4_XS', 24: 'I8', 25: 'I16', 26: 'I32', 27: 'I64', 28: 'F64', 29: 'IQ1_M', 30: 'BF16',
  34: 'TQ1_0', 35: 'TQ2_0', 39: 'MXFP4', 40: 'NVFP4', 41: 'Q1_0', 42: 'Q2_0'
}

export function tensorByteSize(ggmlType: number, dims: number[]): number {
  const traits = GGML_TYPE_TRAITS[ggmlType]
  const elements = dims.reduce((a, b) => a * b, 1)
  if (!traits) return elements // unknown type; reconciled against file size in extractArchInfo
  const [blockSize, bytesPerBlock] = traits
  return Math.ceil(elements / blockSize) * bytesPerBlock
}

/** True when this build has no block layout for the type, so its size is a guess. */
export function isKnownGgmlType(ggmlType: number): boolean {
  return ggmlType in GGML_TYPE_TRAITS
}

/**
 * Sliding-window reader over a file handle. Keeps a buffer and refills it as the parser
 * advances, so we never need the whole file (or even the whole metadata block) in memory.
 */
class ChunkReader {
  private buf = Buffer.alloc(0)
  /** absolute file offset of buf[0] */
  private bufStart = 0
  /** absolute file offset of the cursor */
  private pos = 0

  constructor(
    private fh: FileHandle,
    private fileSize: number,
    private chunkSize = 1 << 20
  ) {}

  get offset(): number {
    return this.pos
  }

  private get local(): number {
    return this.pos - this.bufStart
  }

  /** Guarantee `n` bytes are available at the cursor. */
  private async ensure(n: number): Promise<void> {
    if (this.local >= 0 && this.local + n <= this.buf.length) return
    if (this.pos + n > this.fileSize) {
      throw new Error(`GGUF: unexpected end of file at ${this.pos} (needed ${n} bytes)`)
    }
    // Discard everything before the cursor and read forward.
    const want = Math.max(n, this.chunkSize)
    const size = Math.min(want, this.fileSize - this.pos)
    const next = Buffer.alloc(size)
    const { bytesRead } = await this.fh.read(next, 0, size, this.pos)
    /*
     * A short read is a failure, not a shorter buffer.
     *
     * The count came back and was thrown away, so anything the read did not fill stayed as the
     * zeroes `Buffer.alloc` left there — and the parser read them as real values. On a local disk
     * this does not happen; over SMB, which is where a large model library often lives, it does,
     * and the result is a plausible-looking but wrong architecture: wrong layer count, wrong
     * VRAM estimate, a fit plan that OOMs on load with nothing pointing back to here.
     */
    if (bytesRead < Math.min(n, size)) {
      throw new Error(`GGUF: short read at ${this.pos} (wanted ${size} bytes, got ${bytesRead})`)
    }
    this.buf = next.subarray(0, bytesRead)
    this.bufStart = this.pos
  }

  async u8(): Promise<number> {
    await this.ensure(1)
    const v = this.buf.readUInt8(this.local)
    this.pos += 1
    return v
  }
  async i8(): Promise<number> {
    await this.ensure(1)
    const v = this.buf.readInt8(this.local)
    this.pos += 1
    return v
  }
  async u16(): Promise<number> {
    await this.ensure(2)
    const v = this.buf.readUInt16LE(this.local)
    this.pos += 2
    return v
  }
  async i16(): Promise<number> {
    await this.ensure(2)
    const v = this.buf.readInt16LE(this.local)
    this.pos += 2
    return v
  }
  async u32(): Promise<number> {
    await this.ensure(4)
    const v = this.buf.readUInt32LE(this.local)
    this.pos += 4
    return v
  }
  async i32(): Promise<number> {
    await this.ensure(4)
    const v = this.buf.readInt32LE(this.local)
    this.pos += 4
    return v
  }
  async f32(): Promise<number> {
    await this.ensure(4)
    const v = this.buf.readFloatLE(this.local)
    this.pos += 4
    return v
  }
  async f64(): Promise<number> {
    await this.ensure(8)
    const v = this.buf.readDoubleLE(this.local)
    this.pos += 8
    return v
  }
  async u64(): Promise<number> {
    await this.ensure(8)
    const v = this.buf.readBigUInt64LE(this.local)
    this.pos += 8
    // Counts and offsets in practice fit comfortably in a double.
    return Number(v)
  }
  async i64(): Promise<number> {
    await this.ensure(8)
    const v = this.buf.readBigInt64LE(this.local)
    this.pos += 8
    return Number(v)
  }
  async bool(): Promise<boolean> {
    return (await this.u8()) !== 0
  }
  async str(): Promise<string> {
    const len = await this.u64()
    if (len > 64 * 1024 * 1024) throw new Error(`GGUF: implausible string length ${len}`)
    await this.ensure(len)
    const s = this.buf.toString('utf8', this.local, this.local + len)
    this.pos += len
    return s
  }
  /** Skip a string without materialising it. */
  async skipStr(): Promise<void> {
    const len = await this.u64()
    this.pos += len
    if (this.pos > this.fileSize) throw new Error('GGUF: string overruns file')
  }
  skip(n: number): void {
    this.pos += n
  }
}

const FIXED_WIDTHS: Partial<Record<GgufType, number>> = {
  [GgufType.UINT8]: 1,
  [GgufType.INT8]: 1,
  [GgufType.BOOL]: 1,
  [GgufType.UINT16]: 2,
  [GgufType.INT16]: 2,
  [GgufType.UINT32]: 4,
  [GgufType.INT32]: 4,
  [GgufType.FLOAT32]: 4,
  [GgufType.UINT64]: 8,
  [GgufType.INT64]: 8,
  [GgufType.FLOAT64]: 8
}

async function readScalar(r: ChunkReader, type: GgufType): Promise<GgufValue> {
  switch (type) {
    case GgufType.UINT8: return r.u8()
    case GgufType.INT8: return r.i8()
    case GgufType.UINT16: return r.u16()
    case GgufType.INT16: return r.i16()
    case GgufType.UINT32: return r.u32()
    case GgufType.INT32: return r.i32()
    case GgufType.FLOAT32: return r.f32()
    case GgufType.BOOL: return r.bool()
    case GgufType.STRING: return r.str()
    case GgufType.UINT64: return r.u64()
    case GgufType.INT64: return r.i64()
    case GgufType.FLOAT64: return r.f64()
    default:
      throw new Error(`GGUF: unsupported value type ${type}`)
  }
}

/** Walk past an array without retaining its contents. */
async function skipArray(r: ChunkReader, elemType: GgufType, count: number): Promise<void> {
  const width = FIXED_WIDTHS[elemType]
  if (width !== undefined) {
    r.skip(width * count)
    return
  }
  if (elemType === GgufType.STRING) {
    for (let i = 0; i < count; i++) await r.skipStr()
    return
  }
  throw new Error(`GGUF: cannot skip nested array of type ${elemType}`)
}

export async function readGguf(path: string): Promise<GgufMetadata> {
  const info = await stat(path)
  const fh = await open(path, 'r')
  try {
    const r = new ChunkReader(fh, info.size)

    const magic = await r.u32()
    if (magic !== GGUF_MAGIC) {
      throw new Error(`Not a GGUF file (magic 0x${magic.toString(16)})`)
    }
    const version = await r.u32()
    if (version < 2 || version > 3) {
      // v1 used u32 counts; refuse rather than silently misparse.
      throw new Error(`Unsupported GGUF version ${version}`)
    }
    const tensorCount = await r.u64()
    const kvCount = await r.u64()
    // A real entry takes at least a length-prefixed key and a type (12 bytes) or a name, a
    // dimension count, a type and an offset (24); counts the file is too small to hold are a
    // corrupt header, not a long loop to spend reading zeros out of it.
    if (kvCount * 12 > info.size || tensorCount * 24 > info.size) {
      throw new Error('GGUF: header counts exceed the file size')
    }

    // No prototype: a key named `__proto__` is just a key, and cannot re-point the object.
    const kv: Record<string, GgufValue> = Object.create(null)
    for (let i = 0; i < kvCount; i++) {
      const key = await r.str()
      const type = (await r.u32()) as GgufType
      if (type === GgufType.ARRAY) {
        const elemType = (await r.u32()) as GgufType
        const count = await r.u64()
        if (ELIDE_ARRAY_KEYS.has(key) || count > 4096) {
          await skipArray(r, elemType, count)
          kv[key] = { elided: true, type: elemType, count }
        } else {
          const arr: GgufValue[] = []
          for (let j = 0; j < count; j++) arr.push(await readScalar(r, elemType))
          kv[key] = arr
        }
      } else {
        kv[key] = await readScalar(r, type)
      }
    }

    const tensors: GgufTensorInfo[] = []
    for (let i = 0; i < tensorCount; i++) {
      const name = await r.str()
      const nDims = await r.u32()
      // ggml tensors have at most four dimensions (GGML_MAX_DIMS).
      if (nDims > 4) throw new Error(`GGUF: implausible tensor rank ${nDims}`)
      const dims: number[] = []
      for (let d = 0; d < nDims; d++) dims.push(await r.u64())
      const ggmlType = await r.u32()
      const offset = await r.u64()
      tensors.push({ name, dims, ggmlType, offset, bytes: tensorByteSize(ggmlType, dims) })
    }

    // The alignment is a power of two by the format; anything else would make the data offset NaN
    // or land mid-tensor, so a header that declares one is rejected rather than guessed around.
    const declared = kv['general.alignment']
    const alignment = typeof declared === 'number' ? declared : 32
    if (!Number.isInteger(alignment) || alignment <= 0 || alignment > 2 ** 30 || !Number.isInteger(Math.log2(alignment))) {
      throw new Error(`GGUF: invalid alignment ${String(declared)}`)
    }
    const dataOffset = Math.ceil(r.offset / alignment) * alignment

    return { version, tensorCount, kv, tensors, dataOffset }
  } finally {
    await fh.close()
  }
}

/**
 * Read a model split into several files as the one model it is.
 *
 * Only the first part carries the metadata, and each part carries the directory for its own
 * tensors — Unsloth-style splits put no tensors in the first part at all, so reading it alone made
 * a hundred-gigabyte model look like it held nothing. The parts' directories are joined under the
 * first part's metadata, and the weight total is taken from every part's data section.
 */
export async function readGgufParts(paths: string[]): Promise<{ meta: GgufMetadata; weightBytes: number }> {
  if (!paths.length) throw new Error('No parts to read')
  const first = await readGguf(paths[0])
  const tensors = [...first.tensors]
  let weightBytes = Math.max(0, (await stat(paths[0])).size - first.dataOffset)
  for (const partPath of paths.slice(1)) {
    const part = await readGguf(partPath)
    tensors.push(...part.tensors)
    weightBytes += Math.max(0, (await stat(partPath)).size - part.dataOffset)
  }
  return { meta: { ...first, tensorCount: tensors.length, tensors }, weightBytes }
}

/*
 * Where llama.cpp puts each tensor, by name.
 *
 * Its input layer is pinned to the CPU ("there is very little benefit to offloading the input
 * layer, so always keep it on the CPU" — llama-model.cpp), and these are the tensors its arch table
 * files under LLM_TENSOR_LAYER_INPUT. Everything else outside the blocks belongs to the output
 * layer, which follows the last offloaded block onto a GPU.
 */
const INPUT_LAYER_RE = /^(token_embd|per_layer_token_embd|position_embd|token_types|masked_embd_centroids|masked_embd_ordering)\./
/** Exactly what `--n-cpu-moe` matches (LLM_FFN_EXPS_REGEX), so the costing and the flag agree. */
const ROUTED_EXPERT_RE = /^blk\.\d+\.ffn_(up|down|gate|gate_up)_(ch|)exps/
const BLOCK_RE = /^blk\.(\d+)\./

function num(kv: Record<string, GgufValue>, key: string): number | null {
  const v = kv[key]
  return typeof v === 'number' ? v : null
}

/**
 * Distil the raw metadata into the facts the auto-fit engine needs.
 *
 * Layer/non-layer weight split matters: only tensors inside repeating blocks can be
 * offloaded per-layer, so budgeting has to treat them separately from embeddings and
 * the output head.
 */
/**
 * @param fileSize actual size of the .gguf on disk. Used to reconcile the computed weight total
 *   against reality, which is what keeps an unrecognised quantisation type from silently
 *   under-sizing the model. llama.cpp gains new types regularly (TQ1_0, TQ2_0, MXFP4, ...) and a
 *   type this build does not know would otherwise be counted at one byte per element — an
 *   under-estimate, which is the dangerous direction: the fit engine would plan more context
 *   than fits and the load would OOM.
 */
export function extractArchInfo(meta: GgufMetadata, fileSize?: number, actualWeightBytes?: number): ModelArchInfo {
  const kv = meta.kv
  const arch = typeof kv['general.architecture'] === 'string' ? (kv['general.architecture'] as string) : 'unknown'
  const p = (suffix: string) => num(kv, `${arch}.${suffix}`)

  const blockCount = p('block_count') ?? 0
  const embeddingLength = p('embedding_length') ?? 0
  const headCount = p('attention.head_count') ?? 0
  const headCountKv = p('attention.head_count_kv') ?? headCount
  const contextLength = p('context_length') ?? 0
  const expertCount = p('expert_count') ?? 0
  const expertUsedCount = p('expert_used_count') ?? 0

  // head_dim is stated explicitly by newer converters; otherwise derive it.
  let headDim = p('attention.head_dim') ?? p('attention.key_length') ?? 0
  if (!headDim && headCount > 0 && embeddingLength > 0) {
    headDim = Math.floor(embeddingLength / headCount)
  }

  const tokensKv = kv['tokenizer.ggml.tokens']
  const vocabSize =
    tokensKv && typeof tokensKv === 'object' && 'elided' in tokensKv
      ? tokensKv.count
      : Array.isArray(tokensKv)
        ? tokensKv.length
        : (p('vocab_size') ?? 0)

  // Weight accounting. Block tensors are named "blk.<n>." by convention across architectures.
  let perLayerBytes = 0
  let nonLayerBytes = 0
  const layerDenseBytes = new Array<number>(blockCount).fill(0)
  const layerExpertBytes = new Array<number>(blockCount).fill(0)
  let inputBytes = 0
  let pleBytes = 0
  let outputBytes = 0
  let tokenEmbdBytes = 0
  let hasOutputHead = false
  const quantCounts = new Map<number, number>()
  const unknownTypes = new Set<number>()
  for (const t of meta.tensors) if (!isKnownGgmlType(t.ggmlType)) unknownTypes.add(t.ggmlType)

  /*
   * Reconcile against the file. Tensor data runs from dataOffset to EOF, so that span is the
   * ground truth for how much weight there is. A split model passes the total across its parts.
   *
   * Only the tensors whose type this build cannot size are adjusted: they share whatever the known
   * ones leave unexplained, by element count. Scaling every bucket by one ratio, as before, shrank
   * correctly sized expert and dense layers by a quarter when a 27 GB MXFP4 table was counted as
   * 51 GB, and the planner packed a card to within 0.15 GB of full. Known sizes are exact; when
   * every type is known and the file is still larger, everything is scaled up, never down.
   */
  const actual =
    actualWeightBytes ?? (fileSize && fileSize > meta.dataOffset ? fileSize - meta.dataOffset : undefined)
  const sizeOf = new Map<(typeof meta.tensors)[number], number>()
  for (const t of meta.tensors) sizeOf.set(t, t.bytes)
  if (actual !== undefined && actual > 0) {
    let known = 0
    let unknownElements = 0
    for (const t of meta.tensors) {
      if (isKnownGgmlType(t.ggmlType)) known += t.bytes
      else unknownElements += t.dims.reduce((x, y) => x * y, 1)
    }
    if (unknownElements > 0) {
      const perElement = Math.max(0, actual - known) / unknownElements
      for (const t of meta.tensors) {
        if (!isKnownGgmlType(t.ggmlType)) sizeOf.set(t, t.dims.reduce((x, y) => x * y, 1) * perElement)
      }
    } else if (known > 0 && actual > known * 1.02) {
      // Small deltas are padding and alignment; a larger one is a layout this build misreads.
      const ratio = actual / known
      for (const t of meta.tensors) sizeOf.set(t, t.bytes * ratio)
    }
  }

  for (const t of meta.tensors) {
    const bytes = sizeOf.get(t) ?? t.bytes
    // Only count 2D+ weight tensors toward "the" quant; 1D norms are always F32. The per-layer
    // embedding table is a lookup, not a matmul, and at a quarter of some files it would name them.
    if (t.dims.length >= 2 && !t.name.startsWith('per_layer_token_embd.')) {
      quantCounts.set(t.ggmlType, (quantCounts.get(t.ggmlType) ?? 0) + bytes)
    }

    const block = BLOCK_RE.exec(t.name)
    if (block) {
      perLayerBytes += bytes
      // A block numbered past block_count has nowhere better to go than the last block.
      if (blockCount > 0) {
        const il = Math.min(Number(block[1]), blockCount - 1)
        if (ROUTED_EXPERT_RE.test(t.name)) layerExpertBytes[il] += bytes
        else layerDenseBytes[il] += bytes
      }
      continue
    }

    nonLayerBytes += bytes
    if (INPUT_LAYER_RE.test(t.name)) {
      inputBytes += bytes
      if (t.name.startsWith('per_layer_token_embd.')) pleBytes += bytes
      if (t.name === 'token_embd.weight') tokenEmbdBytes = bytes
    } else {
      outputBytes += bytes
      if (t.name === 'output.weight') hasOutputHead = true
    }
  }

  if (actual !== undefined && actual > 0 && perLayerBytes + nonLayerBytes === 0) {
    // Nothing parsed at all: attribute everything to layers, which the fit engine can offload.
    perLayerBytes = actual
    if (blockCount > 0) layerDenseBytes.fill(actual / blockCount)
  }

  /*
   * A head tied to the token embedding is not shared with it at runtime.
   *
   * llama.cpp creates a second tensor for the output layer from the same data (TENSOR_DUPLICATED),
   * on the output device — so a file with no separate head still costs its embedding matrix once
   * in system RAM and once more on the last GPU.
   */
  if (!hasOutputHead && tokenEmbdBytes > 0) outputBytes += tokenEmbdBytes

  let dominant = 0
  let best = -1
  for (const [type, bytes] of quantCounts) {
    if (bytes > best) {
      best = bytes
      dominant = type
    }
  }

  // Hybrid attention/SSM layout. `full_attention_interval = 4` means one in every four layers
  // is full attention and the rest are state-space layers, whose state is a fixed size rather
  // than one that grows with context.
  const fullAttentionInterval = p('full_attention_interval') ?? 0
  const ssmInnerSize = p('ssm.inner_size') ?? 0
  const ssmStateSize = p('ssm.state_size') ?? 0
  const ssmConvKernel = p('ssm.conv_kernel') ?? 0
  const isHybrid = fullAttentionInterval > 1 && ssmStateSize > 0

  // The engine marks layer il as attention when (il + 1) % interval === 0, i.e. floor(n / interval) of them.
  const attentionLayers = isHybrid ? Math.max(1, Math.floor(blockCount / fullAttentionInterval)) : blockCount
  const ssmLayers = isHybrid ? blockCount - attentionLayers : 0

  // Recurrent state per SSM layer: the convolution window plus the recurrent state itself.
  // llama.cpp keeps both in f32.
  const ssmStateBytesPerLayer = isHybrid
    ? (ssmInnerSize * Math.max(0, ssmConvKernel - 1) + ssmInnerSize * ssmStateSize) * 4
    : 0

  /*
   * Whether the model can draft for itself.
   *
   * Read from the metadata first and confirmed against the tensors, because the two can disagree:
   * a converted file may declare the layer count while the head was stripped during quantisation,
   * and asking llama.cpp to use a head that is not there is a startup failure rather than a
   * degraded mode. Requiring both is what makes this safe to act on without any user
   * configuration — there is nothing to choose and nothing to mismatch.
   */
  const declaredMtp = p('nextn_predict_layers') ?? 0
  const hasMtpTensors = meta.tensors.some((t) => /\.nextn\./.test(t.name))
  const mtpLayers = declaredMtp > 0 && hasMtpTensors ? declaredMtp : 0

  /*
   * A sparse-attention indexer, like Qwen3.8-Flash-Next's QSA, caches beside the KV cache on every
   * attention layer: one indexer key per token, and one pooled key per block of `compress_ratios`
   * tokens. The ratios are per layer, zero on the layers without an indexer.
   */
  const indexerKeyLength = p('attention.indexer.key_length') ?? 0
  const ratios = kv[`${arch}.attention.compress_ratios`]
  const indexerBlock = Array.isArray(ratios)
    ? Math.max(0, ...ratios.filter((r): r is number => typeof r === 'number'))
    : (p('attention.compress_ratios') ?? 0)

  return {
    architecture: arch,
    name: typeof kv['general.name'] === 'string' ? (kv['general.name'] as string) : null,
    blockCount,
    embeddingLength,
    headCount,
    headCountKv,
    headDim,
    contextLength,
    vocabSize,
    quant: GGML_TYPE_NAMES[dominant] ?? `type${dominant}`,
    weightBytes: perLayerBytes + nonLayerBytes,
    perLayerBytes,
    nonLayerBytes,
    expertCount,
    attentionLayers,
    ssmLayers,
    mtpLayers,
    ssmStateBytesPerLayer,
    indexerKeyLength,
    indexerBlock,
    unknownTensorTypes: [...unknownTypes],
    inputBytes,
    pleBytes,
    outputBytes,
    layerDenseBytes,
    layerExpertBytes,
    expertUsedCount
  }
}

/**
 * Detect what a chat template implies about tool support.
 * llama.cpp can force valid tool calls via GBNF regardless, but a template that already
 * knows about tools produces much better results, so we surface the difference.
 */
export function templateSupportsTools(meta: GgufMetadata): boolean {
  const tpl = meta.kv['tokenizer.chat_template']
  if (typeof tpl !== 'string') return false
  return /tool|function_call|tool_calls/i.test(tpl)
}
