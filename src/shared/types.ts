/**
 * Shared types crossing the main <-> renderer boundary.
 * Kept dependency-free so both sides can import it.
 */

// ---------------------------------------------------------------- GGUF / models

export interface GgufTensorInfo {
  name: string
  dims: number[]
  ggmlType: number
  offset: number
  /** computed byte size of the tensor data */
  bytes: number
}

export interface GgufMetadata {
  version: number
  tensorCount: number
  /** Raw metadata key/value pairs, large arrays elided. */
  kv: Record<string, GgufValue>
  tensors: GgufTensorInfo[]
  /** byte offset where tensor data begins */
  dataOffset: number
}

export type GgufValue = string | number | boolean | bigint | GgufValue[] | { elided: true; type: number; count: number }

/** The distilled architecture facts the auto-fit engine actually needs. */
export interface ModelArchInfo {
  architecture: string
  name: string | null
  /** number of transformer blocks */
  blockCount: number
  embeddingLength: number
  headCount: number
  /** GQA: number of KV heads. Falls back to headCount when absent (MHA). */
  headCountKv: number
  /** per-head dimension; derived when not stated explicitly */
  headDim: number
  /** trained context length */
  contextLength: number
  vocabSize: number
  /** dominant quantisation of the weight tensors, e.g. "Q4_K" */
  quant: string
  /** total bytes of tensor data (weights) */
  weightBytes: number
  /** bytes of tensors belonging to repeating blocks, i.e. offloadable per-layer */
  perLayerBytes: number
  /** bytes that always live wherever the output/embedding lives */
  nonLayerBytes: number
  /** Mixture-of-experts expert count, 0 when dense */
  expertCount: number
  /**
   * Layers that actually hold a KV cache.
   *
   * Hybrid architectures (Qwen3.5/3.8, Jamba, Granite-hybrid) interleave full-attention layers
   * with state-space layers. Only the attention layers grow with context; assuming every layer
   * does overestimates the KV cache several-fold and needlessly shrinks the planned context.
   */
  attentionLayers: number
  /** Layers using a recurrent/SSM state instead of a KV cache. */
  ssmLayers: number
  /**
   * Multi-token-prediction layers built into the model itself.
   *
   * Some models ship a small head trained to guess the next few tokens, so they can draft for
   * themselves rather than needing a second model alongside. Qwen3.5 and Qwen3.8 carry one, as
   * `nextn_predict_layers` in the metadata and `blk.N.nextn.*` among the tensors.
   *
   * Zero means the model cannot, which is the whole check: there is no configuration to get
   * wrong and no second file to be incompatible with.
   */
  mtpLayers: number
  /** Per-layer SSM state in bytes. Constant — it does not grow with context length. */
  ssmStateBytesPerLayer: number
  /**
   * Key width of a sparse-attention indexer (Qwen3.8-Flash-Next: 128), or 0 without one. Every
   * attention layer then also caches one indexer key per token, at the key-cache precision.
   */
  indexerKeyLength?: number
  /**
   * Tokens per indexer block (Qwen3.8-Flash-Next's compress ratio, 4), or 0. llama.cpp keeps one
   * pooled f32 indexer key per block per attention layer, so it does not re-pool the context on
   * every token.
   */
  indexerBlock?: number
  /**
   * GGML tensor type ids this build has no block layout for.
   *
   * Non-empty means the weight total was reconciled against the file size rather than computed
   * per tensor. The fit is still sound, but the per-layer split is approximate.
   */
  unknownTensorTypes: number[]
  /*
   * Where llama.cpp will actually put the weights.
   *
   * Optional because records cached before this breakdown existed do not carry it; the fit
   * engine falls back to spreading `perLayerBytes` evenly and treating everything outside the
   * blocks as the output layer, which is what it always assumed.
   */
  /**
   * The input layer: the token embedding, and any per-layer embedding table.
   *
   * llama.cpp keeps its input layer in system RAM unconditionally — it is only ever read a row at
   * a time, so there is nothing for a GPU to accelerate. Charging it to VRAM, as this engine used
   * to, overstated a model's footprint by the size of its vocabulary matrix, and for a model with
   * a large per-layer embedding table by tens of gigabytes.
   */
  inputBytes?: number
  /** Of `inputBytes`, the per-layer embedding (PLE / n-gram lookup) table specifically. */
  pleBytes?: number
  /**
   * The output layer — output head and final norm — which lands on the last GPU whenever any
   * block is offloaded. Includes a copy of the token embedding when the head is tied to it,
   * because llama.cpp duplicates the tensor onto the output device rather than sharing it.
   */
  outputBytes?: number
  /** Non-expert bytes of each repeating block, by block index. */
  layerDenseBytes?: number[]
  /**
   * Routed-expert bytes of each block, by block index — exactly the tensors llama.cpp's
   * `--n-cpu-moe` moves. Zero for dense blocks, and for a block's shared expert, which is used on
   * every token and stays with the rest of the block.
   */
  layerExpertBytes?: number[]
  /** Experts consulted per token (`{arch}.expert_used_count`); 0 for dense models. */
  expertUsedCount?: number
}

export type ReasoningKind = 'none' | 'toggle' | 'effort'

/**
 * What reasoning control a model exposes, read from its own chat template at scan time.
 *
 * There is no metadata key for this and the level names are not standardised — Qwen3.8 takes
 * low/medium/xhigh while gpt-oss takes low/medium/high — so the levels travel with the model
 * rather than being assumed by the UI.
 */
export interface ReasoningSupport {
  kind: ReasoningKind
  /** Accepted levels, ordered weakest to strongest. Empty unless kind is 'effort'. */
  levels: string[]
  /** What the template falls back to when nothing is sent. */
  defaultLevel: string | null
  /** Whether the template itself can switch thinking off, via enable_thinking or an off level. */
  canDisable: boolean
  /**
   * The level name this template accepts for "do not think", if it has one.
   *
   * Not the same question as `canDisable`: a template can be disabled through `enable_thinking`
   * and still validate `reasoning_effort` against a list containing no off value, where sending
   * one raises instead of disabling. Turning thinking off does not depend on this — llama.cpp
   * can end the thought block itself — but the level name is only ever sent when it is here.
   */
  offValue: string | null
  /** Whether the template writes thinking between <think> tags (absent on records from before 1.7.1). */
  thinkTags?: boolean
}

export interface ModelCapabilities {
  vision: boolean
  audio: boolean
  /** model was actually trained on video, as opposed to merely accepting frames */
  nativeVideo: boolean
  /** video is reachable at all (llama.cpp expands video -> frames for any vision model) */
  videoPossible: boolean
  tools: boolean
  mmprojPath: string | null
  reasoning: ReasoningSupport
  /**
   * A multi-token-prediction head in its own file that belongs to this model (Unsloth's
   * `MTP/mtp-*.gguf` for Qwen3.8-Flash-Next), found by the library scan. `gpuBytes` is what it
   * puts on the GPU with its experts and embedding table in system RAM.
   */
  mtpModule?: { path: string; gpuBytes: number } | null
}

export interface ModelRecord {
  id: string
  repo: string | null
  filename: string
  path: string
  bytes: number
  arch: ModelArchInfo | null
  caps: ModelCapabilities
  addedAt: number
  lastUsedAt: number | null
  favourite: boolean
  tags: string[]
  /**
   * Quant as advertised by the filename, e.g. "UD-Q4_K_XL".
   *
   * Distinct from `arch.quant`, which is the dominant tensor type by bytes. Mixed-precision
   * quants (Unsloth's UD series, and others that bump important tensors) legitimately disagree:
   * a file called Q4_K_XL can be mostly Q5_K tensors. Showing the tensor type as though it were
   * the file's quant contradicts its own name, so display prefers this.
   */
  quantLabel: string | null
  /** true when the filename quant and the dominant tensor type disagree */
  mixedQuant: boolean
  /** set when the file could not be parsed */
  error?: string
  /**
   * Every file of a model split into parts, in order; `path` is the first.
   *
   * llama.cpp opens a split model through its first part and finds the rest by name, so only the
   * first is ever passed to it — but all of them are the model, for sizing and for deleting.
   */
  parts?: string[]
}

// ---------------------------------------------------------------- hardware

export interface GpuDevice {
  index: number
  name: string
  vendor: 'nvidia' | 'amd' | 'intel' | 'unknown'
  /** bytes */
  totalVram: number
  /** bytes; -1 when the platform gives us no way to measure it */
  freeVram: number
  /** percent 0-100, -1 when unknown */
  utilisation: number
  /** true when free VRAM is a real measurement rather than an estimate */
  freeIsMeasured: boolean
}

export interface HardwareSnapshot {
  gpus: GpuDevice[]
  totalRam: number
  freeRam: number
  cpuName: string
  cpuThreads: number
  backend: Backend
  takenAt: number
  /**
   * Whether this is an answer or a guess.
   *
   * Provisional when a probe that should have answered timed out or failed: the snapshot then says
   * nothing reliable about GPUs and must not be read as "there are none". Absent on snapshots from
   * before it existed, which are treated as measured.
   */
  detection?: { state: 'measured' | 'provisional'; reason?: string }
}

export type Backend = 'cuda' | 'vulkan' | 'cpu'

// ---------------------------------------------------------------- auto-fit

export type KvType = 'f16' | 'q8_0' | 'q4_0'

export interface FitConstraints {
  /** hard ceiling the user asked for; undefined means "as much as possible" */
  requestedContext?: number
  /** never quantise KV below this */
  minKvType: KvType
  preferredKvType: KvType
  targetContext: number
  idealContext: number
  /** bytes of VRAM deliberately left unused per GPU */
  headroomBytes: number
  /**
   * More headroom on particular cards, keyed by `gpuKey`, learned from how far this model's last
   * load overshot its prediction there.
   */
  learnedHeadroom?: Record<string, number>
  /**
   * Companion weights loaded alongside the model — currently the multimodal projector.
   * llama.cpp places the vision encoder on the primary device, so this is charged there
   * rather than split. Ignoring it is enough to turn a fitting plan into an OOM.
   */
  companionBytes?: number
  /** VRAM a separate MTP draft head takes on the primary device: weights, its cache and buffers. */
  draftBytes?: number
  /** VRAM a head inside the model's own file takes on the last device: its cache and buffers. */
  ownHeadBytes?: number
  /**
   * VRAM each usable card loses to things outside llama.cpp's own buffers: the CUDA runtime, the
   * vision projector, a separate MTP head. Measured from this model's previous load where there is
   * one; a prior from file sizes otherwise. Supersedes companionBytes, draftBytes and ownHeadBytes when given.
   */
  extrasPerGpu?: number[]
  /** Kept free on every card beyond the user's reserve, against allocator slack. */
  safetyBytes?: number
  /** Exact figures llama.cpp reported for configurations already measured, to correct the estimate by. */
  corrections?: PlanCorrection[]
  /**
   * Slots per MoE layer in the GPU expert cache, charged to the card that holds the layer when its
   * experts stay in system RAM: (slots + 1) of that layer's experts. 0 = no cache, -1 = as many as fit.
   */
  expertCacheSlots?: number
  /**
   * Allow planning a context longer than the model was trained for, via rope scaling.
   *
   * Off by default. It works, but the scaling is applied at every length rather than only past
   * the trained one, and long-context evaluations find most models already degrading before
   * their advertised limit — so it is a deliberate choice rather than free headroom.
   */
  allowRopeScaling?: boolean
  /**
   * Key/value cache pairings the backend attends over directly, as `k-v` names such as
   * `q8_0-q4_0`. Unset means every pairing.
   *
   * CUDA builds of llama.cpp compile flash-attention kernels for a fixed list of pairs. Any other
   * pairing still runs, but the whole cache is converted to f16 on every generated token.
   */
  kvPairs?: string[]
  /** user overrides that must be honoured, not silently changed */
  overrides: Partial<{
    contextLength: number
    gpuLayers: number
    kvType: KvType
    batchSize: number
    /** Micro-batch (`--ubatch-size`); what the compute buffers are sized by. */
    ubatchSize: number
    flashAttention: boolean
    tensorSplit: number[]
    /** Precision of the value cache, when it should differ from the keys. */
    kvTypeV: KvType
    /** Blocks whose routed experts stay in system RAM, as llama.cpp's `--n-cpu-moe`. */
    cpuMoeLayers: number
    /**
     * Raw llama.cpp tensor overrides (`--override-tensor`), passed through as given.
     *
     * The escape hatch for a placement this engine does not model. The memory prediction cannot
     * account for it, and the plan says so.
     */
    overrideTensors: string
  }>
}

/** A card's predicted share of a plan, by what it is spent on. */
export interface VramSegments {
  weights: number
  kv: number
  /** Compute buffers, staging for experts in system RAM, and the logits row. */
  compute: number
  /** GPU expert-cache slots for experts kept in system RAM. */
  cache?: number
  /** The CUDA runtime, the vision projector and a separate MTP head. */
  extras?: number
}

/**
 * What llama.cpp itself reported for one configuration, against what the estimate said.
 *
 * `offset` is per usable card: measured minus estimated, for llama.cpp's own buffers only (the
 * expert cache and the extras are counted separately and exactly).
 */
export interface PlanCorrection {
  contextLength: number
  kvType: KvType
  kvTypeV: KvType
  ubatch: number
  flashAttention: boolean
  gpuLayers: number
  cpuMoeLayers: number
  layerSplit: number[]
  offset: number[]
}

/** A card a plan places work on, as it was measured when the plan was made. */
export interface PlanDevice {
  index: number
  name: string
  totalVram: number
  /** -1 when the driver cannot report it. */
  freeVram: number
  measured: boolean
}

export interface FitPlan {
  /** human-facing label, e.g. "Max context" */
  label: string
  contextLength: number
  /**
   * Precision of the key cache.
   *
   * Named without a suffix because it is the half that decides quality: keys quantised too far
   * break a model outright, where values tolerate it almost unnoticed.
   */
  kvType: KvType
  /** Precision of the value cache, which is allowed to be coarser than the keys. */
  kvTypeV: KvType
  /**
   * Tokens the model drafts ahead of itself each step, when it can.
   *
   * Carried on the plan rather than read at spawn time so a plan is loaded the way it was costed.
   */
  draftMax?: number
  /** A separate MTP head file to draft with, charged to the primary device when planned. */
  draftModule?: string
  /**
   * How many of the model's blocks are offloaded to GPU.
   *
   * llama.cpp offloads from the end and counts its output layer as one more, so these are the
   * *last* `gpuLayers` blocks, and the output head goes with them whenever this is above zero.
   * See `nglFor` for how that becomes `-ngl`.
   */
  gpuLayers: number
  totalLayers: number
  /** proportional split across devices, summing to 1 */
  tensorSplit: number[]
  /**
   * Blocks per GPU in order, the output layer counted on the last one.
   *
   * llama.cpp assigns layers by cumulative fraction, so passing these counts as the split
   * reproduces exactly the ranges that were costed — where a rounded fraction could move a
   * boundary block to the other card.
   */
  layerSplit?: number[]
  /**
   * Blocks whose routed experts are kept in system RAM (llama.cpp `--n-cpu-moe`), counted from
   * the first block. Zero for dense models and for plans where every expert fits on the GPUs.
   */
  cpuMoeLayers?: number
  /** GPU expert-cache slots per host-expert layer this plan was costed with (LLAMA_MOE_EXPERT_CACHE). */
  expertCacheSlots?: number
  /** Raw tensor overrides passed straight through to llama.cpp. */
  overrideTensors?: string
  /** Each card's predicted share by kind, in the same order as `predictedVramPerGpu`. */
  vramSegments?: VramSegments[]
  /** The cards those per-card figures belong to, in the same order. */
  devices?: PlanDevice[]
  batchSize: number
  /** `--ubatch-size`; absent on plans saved before it was set explicitly. */
  ubatchSize?: number
  flashAttention: boolean
  /** predicted bytes per GPU */
  /** Everything the card loses when this plan loads: llama.cpp's buffers, the expert cache and the extras. */
  predictedVramPerGpu: number[]
  /** llama.cpp's own buffers per card, as predicted (exact when `measured`). */
  llamaVramPerGpu?: number[]
  /** GPU expert cache per card. */
  cacheVramPerGpu?: number[]
  /** Runtime, vision projector and MTP head per card. */
  extrasPerGpu?: number[]
  /** Left free on each card: the user's reserve plus a small allowance for allocator slack. */
  reservePerGpu?: number[]
  /** True when llama.cpp's own dry run confirmed this exact configuration. */
  measured?: boolean
  /** Expected generation speed, and whether it comes from this machine's past runs or an estimate. */
  tokensPerSecond?: number
  speedSource?: 'measured' | 'calibrated' | 'estimate'
  predictedHostBytes: number
  kvBytes: number
  weightsOnGpuBytes: number
  overheadBytes: number
  /** true when some layers run on CPU */
  spillsToHost: boolean
  /** rough relative speed score, higher is faster */
  speedScore: number
  /** why this plan looks the way it does, shown to the user */
  rationale: string[]
}

export interface FitResult {
  /** the plan the engine would load by default */
  chosen: FitPlan | null
  /** alternatives shown when the target could not be met */
  alternatives: FitPlan[]
  /** true when we could not meet targetContext and the user must decide */
  needsUserChoice: boolean
  hardware: HardwareSnapshot
  notes: string[]
}

// ---------------------------------------------------------------- agent

export type ToolTier = 'read' | 'write' | 'execute'

export interface ToolDefinition {
  name: string
  description: string
  tier: ToolTier
  /** JSON Schema for the arguments; compiled to GBNF for constrained sampling */
  parameters: Record<string, unknown>
  /** when true, this tool is never offered to remote sessions unless remote tools are enabled */
  sensitive?: boolean
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  /** Shared by the calls one step of the model made together, so a rebuilt history can regroup them. */
  batch?: string
  /** Set when the arguments the model wrote were not valid JSON; the call is answered without being run. */
  invalid?: string
}

export interface ToolResult {
  callId: string
  ok: boolean
  /** what goes back into the model's context, already truncated */
  content: string
  /** path to the full output when it was truncated */
  fullOutputPath?: string
  truncated: boolean
  error?: string
  durationMs: number
}

export type PermissionDecision =
  | 'allow-once'
  | 'allow-tool'
  | 'allow-exact'
  | 'deny'

export interface PermissionRequest {
  id: string
  tool: string
  tier: ToolTier
  args: Record<string, unknown>
  /** fully resolved, canonicalised description of what will happen */
  resolved: string
  /** set when the request hit the hard-block list */
  hardBlocked: boolean
  blockReason?: string
}

/**
 * A clarifying question the agent has paused to ask.
 *
 * Distinct from a PermissionRequest: that one asks whether an action may happen, and its only
 * answers are approve or deny. This asks what the user actually wants, and the turn is blocked
 * until they say — which is the point. Without it an agent that hit an ambiguity had two bad
 * options: guess, or abandon the turn and ask in its final reply.
 */
export interface AgentQuestion {
  id: string
  question: string
  /** Suggested answers. The user may always type their own instead. */
  options: string[]
}

/**
 * A file that was sent with a message, as the transcript needs to show it.
 *
 * Deliberately not a path. The renderer fetches bytes by id through a route that resolves the
 * id against the database, so a remote session cannot ask for a file that was never attached —
 * and the machine's directory layout never leaves the main process.
 */
export interface MessageAttachment {
  id: string
  kind: 'image' | 'audio' | 'video' | 'doc'
  /** Basename, for the caption and the download name. */
  name: string
  bytes?: number
  /**
   * Whether a second, re-encoded version exists to compare the original against.
   *
   * Only videos have one: what reaches the model is sampled, cropped and reduced, and being able
   * to watch that rather than infer it from a sentence is the difference between trusting the
   * optimisation and guessing at it.
   */
  optimised?: boolean
  /** What the sampler did, in the same words the composer reported at send time. */
  note?: string
}

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  /** Files sent with this message. Absent on everything the model produced. */
  attachments?: MessageAttachment[]
  /** The model's chain of thought, when it produced one. */
  reasoning?: string
  /**
   * The course of action Ultra settled on for this turn, on the message that opened it.
   *
   * Kept because it directs everything the turn then does — a transcript showing the work but
   * not the plan behind it is hard to read back later.
   */
  plan?: string
  toolCalls?: ToolCall[]
  toolResult?: ToolResult
  /** How many pictures this tool result showed the model, kept with the conversation and shown under it. */
  toolImages?: number
  /**
   * An instruction the agent loop sent the model straight after this reply.
   *
   * Not a message of the user's and never shown as one, but part of what the model was sent, so
   * it is kept here for a history rebuilt from storage to send again in the same place.
   */
  followUp?: string
  createdAt: number
}

export interface AgentSessionState {
  id: string
  title: string
  /** Protected by a password and not unlocked: nothing else here is filled in. */
  locked?: boolean
  /** Quick compacts in force: the stretches of the conversation sent in a shortened form, and how hard each was shortened (1 to 5). */
  quick?: { v: 2; segments: { upto: string; level: number }[] } | null
  cwd: string
  planMode: boolean
  messages: AgentMessage[]
  taskList: { id: string; text: string; done: boolean }[]
  createdAt: number
  updatedAt: number
  /**
   * Context tokens this conversation was last measured to occupy, if it has ever run a turn.
   *
   * Restores the reading when a conversation is reopened, so it is not blank until the next
   * message. Counted by whichever model was loaded at the time, so it is approximate under a
   * different one until that model reports for itself.
   */
  contextUsed?: number
  /**
   * A summary standing in for the earliest part of this session, when it has been compacted.
   *
   * The transcript keeps every message; this is what the *model* is sent in their place. Held
   * on the session rather than in the rolling history because every turn rebuilds that history
   * from storage — a compaction that lived only in memory was undone by the next message.
   */
  summary?: string
  /** The last message the summary covers. Everything after it is sent verbatim. */
  summaryUpto?: string
}

// ---------------------------------------------------------------- settings

export type CompactionStrategy = 'auto-compact' | 'sliding-window'

export interface AppSettings {
  modelsDir: string | null
  /** Further folders whose models are listed and loaded in place. Downloads and imports still go to modelsDir. */
  extraModelDirs: string[]
  hfToken: string | null
  autoFit: {
    minKvType: KvType
    preferredKvType: KvType
    targetContext: number
    idealContext: number
    headroomMb: number
    /** Allow planning past the model's trained context using rope scaling. */
    allowRopeScaling: boolean
  }
  speculative: {
    /** Applies only to models carrying a multi-token-prediction head; others ignore it. */
    enabled: boolean
    /** Tokens drafted per step. */
    nMax: number
    /**
     * Self-speculation from n-grams already in the conversation (llama.cpp `--spec-type`), for any
     * model. Strong when the reply repeats text it has seen, such as rewriting a file. 'off' = none.
     */
    ngram: 'off' | 'ngram-mod' | 'ngram-simple'
  }
  runtime: {
    /**
     * How model weights are read.
     *
     * llama.cpp memory-maps by default, which is right when the weights end up on the GPU and
     * wrong when a mixture-of-experts model reads gigabytes of experts from system RAM on every
     * token: a mapped page the OS has reclaimed becomes a fault and a disk read mid-answer.
     * 'auto' loads them into ordinary memory when the plan says they fit and maps them otherwise.
     */
    loadMode: 'auto' | 'ram' | 'mmap'
    /** CPU threads for generation; 0 lets llama.cpp choose, which counts physical cores. */
    threads: number
    /**
     * Keep the state of the Agent's instructions (system prompt and tools) on disk, so a freshly
     * loaded model restores them from a file instead of reading thousands of tokens again.
     */
    keepInstructions: boolean
    /** CPU threads while reading prompts (`--threads-batch`); 0 = the same as generation. */
    threadsBatch: number
    /** Pin each CPU thread to its own core (OpenMP places), close together or spread out. */
    pinThreads: 'off' | 'close' | 'spread'
    /**
     * GPU slots per MoE layer for experts that live in system RAM (LLAMA_MOE_EXPERT_CACHE): the most
     * recently used experts are computed on the GPU instead. 0 = off, -1 = as many as the free VRAM holds.
     */
    expertCache: number
    /**
     * Let llama.cpp re-lay CPU-side weights for its fastest CPU kernels. Re-laid weights can no
     * longer be copied to the GPU for long prompts, so turning this off moves that work there.
     */
    repack: boolean
    /**
     * Logical batch (`--batch-size`): the most prompt tokens handed to llama.cpp per step. 0 = automatic.
     */
    batchSize: number
    /**
     * Micro-batch (`--ubatch-size`): the tokens actually computed at once. Larger reads long prompts
     * faster and costs VRAM in the compute buffers, which the planner accounts for. 0 = automatic.
     */
    ubatchSize: number
    /**
     * Read a conversation into the model when its message box is clicked, instead of when the
     * message is sent. Only does anything when the model is not already holding that conversation.
     */
    warmConversations: boolean
    /**
     * Keep what the model has read of a conversation on disk, so coming back to it after another
     * conversation, a model reload or a restart costs a file read instead of reading it all again.
     *
     * Off unless asked for: a long conversation is gigabytes. `folder` empty means beside the
     * models folder. `budgetGb` is the most the folder may hold; the least recently used
     * conversations go first, and pinned ones never.
     */
    /** `version` marks the one-time switch to on by default; see migrateStateCache. */
    stateCache: { enabled: boolean; budgetGb: number; folder: string; version?: number }
  }
  /**
   * What each request asks of the model: a system prompt for chats, and the sampling parameters.
   *
   * None of it needs the model reloaded — it travels with every request — which is why it lives in a
   * panel beside the conversation rather than in Settings.
   */
  generation: {
    systemPrompt: string
    sampling: import('./sampling').SamplingSettings
  }
  reasoning: {
    /**
     * Show the model its own reasoning from earlier turns, not only from the current one.
     *
     * Lets it remember why it decided what it did a few messages back. Costs context in
     * proportion to how much it thinks, and takes effect on the next model load.
     */
    preserve: boolean
  }
  agent: {
    enabled: boolean
    planMode: boolean
    compaction: CompactionStrategy
    /**
     * Summarise with a separate small model instead of the loaded one.
     *
     * Compaction on a large model re-reads the transcript and writes the summary at that model's
     * speed — minutes, on one running partly from system RAM. A small model beside it does the
     * same passes far faster, at some cost in how well it summarises, so it is off until chosen.
     */
    summarizer: {
      enabled: boolean
      /** A library model id; null until one is picked. */
      modelId: string | null
      /** 'auto' puts it on a GPU with room beside the loaded model, and on the CPU otherwise. */
      placement: 'auto' | 'gpu' | 'cpu'
    }
    maxToolCallsPerTurn: number
    commandTimeoutMs: number
    hardBlocksDisabled: boolean
    remoteToolsEnabled: boolean
  }
  /**
   * The effort level above the model's own maximum.
   *
   * Everything here is spent per answer and sequentially — the runtime holds a single slot, so
   * samples cannot overlap — which makes these the settings most able to turn a fast model into
   * a slow one. They are surfaced next to the control that switches Ultra on, rather than buried
   * in Settings, so the cost is visible at the moment it is chosen.
   */
  ultra: {
    /** Independent attempts before the synthesis pass. */
    samples: number
    /**
     * Thinking floor, as a multiple of what the model produced unprompted.
     *
     * A model that stops after 400 tokens of reasoning at 2.5x is pushed to roughly 1000 before
     * it is allowed to answer.
     */
    thinkingFactor: number
    /** Give up forcing after this many continuations, however short the thinking still is. */
    maxContinuations: number
  }
  downloads: {
    /**
     * Connections used per file. One is the classic single stream; more splits the file into
     * ranges fetched at once, which helps only when a single connection is not already saturating
     * the line.
     */
    connections: number
    /** Settings migration marker; see migrateDownloads. */
    version?: number
  }
  video: {
    /**
     * How a video's share of the context window is spent.
     *
     * Frames cost tokens by area, so this is a direct trade between how many frames are sent and
     * how legible each one is. 'motion' takes many small frames, for following what happens;
     * 'detail' takes fewer large ones, for reading text on screen.
     */
    detail: 'motion' | 'balanced' | 'detail' | 'high'
    /** Fraction of the context window one video may occupy, 0-1. */
    contextShare: number
    /** Ceiling on sampling rate in frames per second. */
    maxFps: number
    /** Size of the video track relative to a full frame, 0.25-1. */
    trackScale: number
    /** Share of the budget kept for full-resolution stills, when the track is reduced. */
    stillShare: number
    /** Drop frames that are near-copies of the one before them. */
    dropDuplicates: boolean
    /** Crop away the part of the frame that never changes. */
    cropStatic: boolean
  }
  server: {
    enabled: boolean
    port: number
    apiKey: string | null
    jitLoad: boolean
  }
  remote: {
    enabled: boolean
    mode: 'tunnel' | 'own-domain'
    domain: string | null
  }
  ui: {
    closeAction: 'ask' | 'tray' | 'quit'
  }
  /** Chat's scratchpad: the temporary space a chat's model works in. See main/scratchpad. */
  scratchpad: {
    /** 'memory' keeps everything in RAM and never on disk; 'folder' keeps files in `folder`. */
    location: 'memory' | 'folder'
    /** Used when location is 'folder'. The app keeps its files in a subfolder of its own there. */
    folder: string
    /** A file the model has not read or written for this many minutes is deleted. */
    idleMinutes: number
  }
}

/** A file staged for sending, as the renderer sees it. */
export interface AttachmentInfo {
  path: string
  name: string
  kind: 'image' | 'audio' | 'video' | 'doc'
  bytes: number
  /** Why this file will not be used as expected, if it will not. */
  warning: string | null
}
