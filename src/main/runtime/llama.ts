/**
 * llama-server supervision and the OpenAI-compatible client used to talk to it.
 *
 * The child always binds to 127.0.0.1 on an ephemeral port — it is never exposed directly.
 * Anything reaching it from outside the machine goes through our own authenticated layer.
 *
 * Tool calling goes through llama.cpp's native OpenAI-style `tools` parameter (enabled by
 * `--jinja`), which uses the model's own template handler where one exists and a generic,
 * grammar-constrained handler otherwise — so a model whose template knows nothing about tools
 * is still held to a structurally valid call. That constraint is llama.cpp's own; this said we
 * attached a GBNF grammar as well, which was never true. `CompletionOptions.grammar` exists and
 * is forwarded, but nothing in the app sets it (see agent/gbnf.ts, which is written and tested
 * but not wired to anything).
 */

import { spawn, ChildProcess } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import { EventEmitter } from 'node:events'
import type { Backend, FitPlan, ModelRecord, ToolDefinition } from '@shared/types'
import { explainReread, extendsPrevious, isLargeReread, shapeOf, type RereadReport, type SentShape } from './reuse-meter'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { app } from 'electron'
import { childEnv, llamaServerPath } from './binaries'
import { hostCacheBudgetMb } from './host-budget'
import { TOOL_OUTPUT_DIR, defaultModelsDir } from '../storage/paths'
import { loadSettings } from '../storage/settings'
import { placementArgs, ropeScale } from '../autofit/placement-args'
import { logger } from '../log'
// Relative, not `@shared`: the main-process bundle has no such alias for value imports.
import { DEFAULT_TEMPERATURE, DEFAULT_TOP_P, SAMPLING_FIELDS, type SamplingOptions } from '../../shared/sampling'
import { draftModuleArgs, SIDECAR_MAX_DRAFT } from '../models/draft-module'
import { MEDIA_MARKER } from './state-cache'
import { missingComponentMessage } from '../../shared/vendor'
import { errorMessage } from '../../shared/format'
import { sleep } from '../util/sleep'
import { countRequest, countText, type CountableRequest, type RequestCount } from './request-count'
import { stopOrTimeoutScope } from '../stop-or-timeout'

/**
 * Environment for llama-server from the runtime settings.
 *
 * Pinning goes through OpenMP, which the shipped CPU backends use for their threads, so llama.cpp's
 * own --cpu-mask does not reach them. The expert cache lives in the patched llama.dll, which the
 * official llama-server has no flag for, so it is configured by environment.
 */
function runtimeEnv(plan: FitPlan): NodeJS.ProcessEnv {
  const r = loadSettings().runtime
  const env: NodeJS.ProcessEnv = {}
  // Pinning more threads than cores puts two on one core, which measured 1.6 tokens/s instead of 28.
  const cores = Math.max(1, Math.floor(os.cpus().length / 2))
  if ((r.pinThreads === 'close' || r.pinThreads === 'spread') && r.threads <= cores) {
    env.OMP_PLACES = 'cores'
    env.OMP_PROC_BIND = r.pinThreads
  }
  // The plan carries the slot count it was costed with, so the process cannot take more VRAM than planned.
  const slots = Math.floor(Number(plan.expertCacheSlots) || 0)
  if (slots > 0) env.LLAMA_MOE_EXPERT_CACHE = String(slots)
  return env
}

/** Location of the stand-in server used when LLMM_MOCK_LLAMA=1. */
function mockServerPath(): string {
  return process.env.LLMM_MOCK_SCRIPT ?? path.join(app.getAppPath(), 'scripts', 'mock-llama.mjs')
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (typeof addr === 'object' && addr) {
        const port = addr.port
        srv.close(() => resolve(port))
      } else {
        srv.close(() => reject(new Error('could not allocate a port')))
      }
    })
    srv.on('error', reject)
  })
}

export interface LoadedModel {
  model: ModelRecord
  plan: FitPlan
  port: number
  startedAt: number
  /**
   * Set when the vision projector could not get the VRAM it asked for at load time.
   *
   * llama.cpp treats that allocation failure as non-fatal: it logs the error, carries on, and
   * reports the model loaded. The model then works perfectly for text and segfaults the first
   * time an image or a video reaches it, taking the conversation and the loaded weights with it.
   * Recorded here so media can be refused with an explanation instead.
   */
  visionUnavailable?: string
}

export interface ContentPart {
  type: 'text' | 'image_url' | 'input_audio' | 'input_video'
  text?: string
  image_url?: { url: string }
  input_audio?: { data: string; format: string }
  /**
   * A whole video, handed to the server rather than pre-split into images.
   *
   * llama.cpp expands it through ffmpeg and encodes it as video — pairing consecutive frames
   * into 6-channel super-frames with a 3D convolution, applying temporal M-RoPE, and
   * interleaving timestamps. Sending the same frames as separate `image_url` parts gets none of
   * that: twice the tokens, no motion, and no sense of when anything happened.
   */
  input_video?: { data?: string; url?: string }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentPart[]
  tool_call_id?: string
  name?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  /**
   * What the model thought on a past turn, handed back so it can remember it.
   *
   * Reasoning models return their thinking separately from the answer, and templates that support
   * it render a past turn with its thinking included. Leaving it off meant the model saw only what
   * it had said, never why. It costs context in proportion to how much the model thinks, which is
   * why it follows a setting.
   */
  reasoning_content?: string
}

/**
 * Everything a request can ask of the server.
 *
 * The sampling parameters — temperature, top-p, penalties, seed, stop strings and the rest — come
 * from the table the parameters panel is drawn from, so a parameter added there is one requests
 * can carry.
 */
export interface CompletionOptions extends SamplingOptions {
  messages: ChatMessage[]
  /** OpenAI-style tool definitions; llama.cpp maps these onto the model's template */
  tools?: ToolDefinition[]
  /** GBNF grammar to constrain sampling — the safety net for weak tool models */
  grammar?: string
  /**
   * Reasoning effort, as named by the model's own chat template.
   *
   * llama-server does not interpret this: it hands the value to the template, which is why the
   * level names differ per model (Qwen3.8 wants 'xhigh', gpt-oss wants 'high'). Passing a name
   * the template does not recognise makes it raise, so this must come from the detected set.
   * The literal 'none' is llama.cpp's own switch for turning thinking off.
   */
  reasoningEffort?: string
  /** Extra Jinja variables — used for `enable_thinking` on models with a plain toggle. */
  chatTemplateKwargs?: Record<string, unknown>
  /**
   * Token budget for thinking; 0 ends it immediately.
   *
   * This one is llama.cpp's, not the template's — it closes the thought block itself rather than
   * asking the template to skip it. That makes it the only way to stop a model thinking when its
   * template offers no switch of its own, which is the common case for effort-only templates
   * like Qwen3.8's: they enumerate levels and provide no way to say "none".
   */
  reasoningBudget?: number
  /**
   * Resume the last assistant message rather than starting a new one.
   *
   * The template is rendered without a generation prompt, so the model picks up from the exact
   * character its previous answer stopped at instead of opening a fresh turn. Continuing any
   * other way — an empty user turn, a "carry on" instruction — changes what the model was asked
   * and shows up in what it writes.
   *
   * Requires the final message in `messages` to be the assistant's. llama.cpp rejects the pair
   * `add_generation_prompt` and `continue_final_message` both being true, hence the explicit
   * false alongside it.
   */
  continueFinal?: boolean
  /**
   * The conversation this request belongs to.
   *
   * Sent nowhere. It is how a prompt that had to be read again is traced to its cause, and how a
   * conversation is known to be the one the server still holds.
   */
  cacheKey?: string
  /**
   * Read the prompt and stop, without writing a reply.
   *
   * The server still samples one token, which is thrown away. What is kept is its cache: the
   * conversation is read now, while nobody is waiting, instead of when the next message is sent.
   */
  processOnly?: boolean
  /**
   * Forbid tool calls while still sending the tools.
   *
   * Leaving the tools out would change the start of the prompt, and the whole conversation
   * would be read again; the server keeps them in the prompt and refuses to call them.
   */
  toolChoice?: 'none'
  /** Work done while nobody is waiting; any other request stops it and goes first. */
  background?: boolean
  signal?: AbortSignal
}

export interface StreamedToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  /** Set when the arguments were not valid JSON: why, and what arrived. `args` is then empty. */
  invalid?: string
}

/**
 * The server gave up part-way through a reply.
 *
 * llama-server reports a failure after the stream has started as a `data: {"error": …}` frame and
 * then closes the connection. The usual cause is its own parser rejecting what the model wrote —
 * a tool call that does not match the template's format. Frames without `choices` used to be
 * skipped, so this arrived as a stream that simply ended and the turn finished as though the
 * model had chosen to stop, with the call it was in the middle of making gone.
 */
export class ServerStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerStreamError'
  }
}

export type StreamEvent =
  | { type: 'text'; text: string }
  /** Why generation ended: 'stop', 'length' (ran out of tokens or context) or 'tool_calls'. */
  | { type: 'finish'; reason: string }
  /**
   * The model's chain of thought.
   *
   * llama.cpp defaults to `--reasoning-format deepseek`, which strips <think> blocks out of the
   * answer and returns them separately as `reasoning_content`. Reading only `content` therefore
   * discarded the whole of a reasoning model's thinking without leaving any trace that it had
   * happened — the answers looked clean, and the thought process was simply gone.
   */
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; call: StreamedToolCall }
  /**
   * A tool call the model is still writing.
   *
   * Calls are only complete once their arguments have finished arriving, so a finished
   * `tool_call` cannot be emitted until the stream ends — which means everything between the
   * model deciding to act and the call being ready was silence. On a long argument, a file being
   * written or a command being composed, that is several seconds of the agent appearing to have
   * stopped.
   *
   * `args` is the raw JSON accumulated so far and is therefore usually incomplete: `{"path":"no`
   * is a normal value for it. It is for showing, not for parsing — the finished `tool_call`
   * carries the parsed arguments.
   */
  | { type: 'tool_call_partial'; index: number; name: string; args: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  /**
   * How far the server has got through *reading* the prompt, before generation begins.
   *
   * A long conversation, a big pasted document or a model that has just been loaded can all
   * spend many seconds here producing nothing, which from the outside is indistinguishable
   * from the app having hung. llama.cpp only reports it when asked (`return_progress`).
   *
   * `total` counts the whole prompt and `cached` the prefix served from the KV cache, so a
   * follow-up in a long conversation legitimately starts at a high percentage rather than at
   * zero — that prefix really is already done.
   */
  | { type: 'prompt_progress'; processed: number; total: number; cached: number; percent: number }
  /**
   * How much of the context window this conversation is currently occupying.
   *
   * Both numbers come from the server rather than being estimated here. The prompt total arrives
   * with the first progress frame, well before any output, and generated tokens are added to it
   * as they stream — so the figure is live during a response rather than a number that jumps
   * once the turn is over.
   *
   * Reasoning counts. It occupies the window exactly as answer text does, and on a thinking
   * model it is frequently the larger half.
   */
  | { type: 'context'; used: number; max: number }
  /** How fast the reply is being written, as the server measures it, a couple of times a second. */
  | { type: 'speed'; tokensPerSecond: number; tokens: number }

export interface Timings {
  ttftMs: number | null
  totalMs: number
  /**
   * Tokens in the prompt, as reported by the server.
   *
   * Needed for an OpenAI-shaped `usage` block: clients that track cost read prompt_tokens and
   * total_tokens, and a response carrying only completion_tokens makes them report undefined.
   */
  promptTokens: number
  completionTokens: number
  tokensPerSecond: number
}


/**
 * Where conversations' saved states are kept, or null when keeping them is switched off.
 *
 * Beside the models folder unless a folder is named: states are gigabytes, and the models folder
 * is on the drive that was chosen for holding gigabytes.
 */
function stateFolderPath(): string {
  const s = loadSettings()
  return s.runtime.stateCache?.folder || path.join(path.dirname(s.modelsDir ?? defaultModelsDir()), 'LLMManagerStates')
}

/** Where saved states live. Always somewhere: saving is the Save state button's, not a setting's. */
export function stateCacheFolder(): string | null {
  return stateFolderPath()
}

/** Where the server may save states: conversations, when the user saves one, and the agent's instructions. */
export function slotSaveFolder(): string | null {
  return stateFolderPath()
}

/**
 * What a save during a turn is given: the request that resumes the reply stopped for it (the
 * conversation with the reply so far as its final message, which is exactly what the server should
 * hold when it saves), and that reply, thinking and answer.
 */
export interface TurnSaveMoment {
  resume: CompletionOptions
  reply: { content: string; reasoning: string }
}

function textOf(content: ChatMessage['content']): string {
  return typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('')
}

export class LlamaRuntime extends EventEmitter {
  private child: ChildProcess | null = null
  private current: LoadedModel | null = null
  private starting: Promise<LoadedModel> | null = null
  /**
   * Bumped by every public unload. A load remembers the value it was asked under and gives up when
   * it has changed, so an unload (or a quit) that arrives while a load is still queued, or between
   * its steps before the server exists, cancels it instead of being silently outrun by it.
   */
  private generation = 0
  /** Children this class stopped on purpose, so their exit is not reported as a crash. */
  private stoppedOnPurpose = new WeakSet<ChildProcess>()
  private lastTimings: Timings | null = null
  /** What the last request sent, which is what the server's cache now holds. */
  private lastShape: SentShape | null = null
  /** Whether that request only read a conversation ahead of its next message. */
  private lastWasReadAhead = false
  /** The folder the running server was started able to save states into, if it was. */
  private stateDir: string | null = null
  /** What a saved state must match to be loaded: this model, loaded this way, by this server build. */
  private stateFingerprint = ''
  /** Work running while nobody waits, and how to stop it. */
  private idleJob: { abort: AbortController; done: Promise<void> } | null = null
  /** Cleared whenever the loaded model changes; see modalities(). */
  private modalityCache: { vision: boolean; audio: boolean; video: boolean } | null = null

  get loaded(): LoadedModel | null {
    return this.current
  }

  get timings(): Timings | null {
    return this.lastTimings
  }

  /**
   * Whether sending this would only add to what the server already holds.
   *
   * After a conversation has been read ahead, what the server holds ends in a stand-in for the
   * next message. That stand-in is not part of the conversation, so it is left out of the
   * comparison: a conversation already read ahead is not read ahead a second time.
   */
  holds(next: Parameters<typeof shapeOf>[0]): boolean {
    const held = this.lastShape
    if (!held) return false
    const base = this.lastWasReadAhead ? { ...held, messages: held.messages.slice(0, -1) } : held
    return extendsPrevious(base, shapeOf(next))
  }

  /**
   * Record that the server now holds exactly this conversation.
   *
   * After a state is saved or loaded nothing was sent through `streamEvents`, so nothing else
   * would know, and the conversation would be read ahead again the moment it was opened.
   */
  assumeHeld(req: Parameters<typeof shapeOf>[0]): void {
    this.lastShape = shapeOf(req)
    this.lastWasReadAhead = false
  }

  /**
   * Make the server let go of the conversation it holds: its slot emptied and nothing recorded as
   * held. For a conversation that has just been locked, whose words should not stay in the server.
   */
  async eraseHeld(): Promise<void> {
    const loaded = this.current
    this.lastShape = null
    this.lastWasReadAhead = false
    if (!loaded) return
    // Bounded: a wedged server would otherwise hold up locking the conversation for good.
    await fetch(`http://127.0.0.1:${loaded.port}/slots/0?action=erase`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000)
    }).catch(() => undefined)
  }

  /** Where and under what identity states are saved, when the running server can save them. */
  get stateStore(): { base: string; dir: string; fingerprint: string } | null {
    const loaded = this.current
    if (!loaded || !this.stateDir) return null
    return { base: `http://127.0.0.1:${loaded.port}`, dir: this.stateDir, fingerprint: this.stateFingerprint }
  }

  /** Whether what the server holds ends in a read-ahead's stand-in for the next message. */
  get heldIsReadAhead(): boolean {
    return this.lastWasReadAhead
  }

  /** The conversation the server's cache belongs to, when the last request named one. */
  get heldKey(): string | undefined {
    return this.lastShape?.key
  }

  /**
   * Run something while nobody is waiting on the model.
   *
   * One at a time, and never in the way: the next ordinary request stops it and waits for it to
   * unwind before starting, so warming a conversation can never delay the message it was for.
   */
  async runIdle(job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.preemptIdle()
    const abort = new AbortController()
    const done = job(abort.signal).catch((err) => {
      if (!abort.signal.aborted) logger.warn('prompt', 'background work failed', err)
    })
    const entry = { abort, done }
    this.idleJob = entry
    await done
    if (this.idleJob === entry) this.idleJob = null
  }

  /** Stop background work, if any, and wait until it has let go of the server. */
  async preemptIdle(): Promise<void> {
    const job = this.idleJob
    if (!job) return
    this.idleJob = null
    job.abort.abort()
    await job.done
  }

  get idleBusy(): boolean {
    return this.idleJob !== null
  }

  /**
   * What the running server will actually accept, as it reports it.
   *
   * Distinct from the model's own capabilities. `caps.nativeVideo` says the weights were trained
   * on video; this says the build in front of us can decode one — which additionally needs mtmd
   * video support compiled in, a projector loaded, and ffmpeg findable on PATH. Either can be
   * true without the other, and sending a video to a server that cannot take one is an error the
   * user sees rather than a graceful fallback.
   *
   * Cached per load, since it cannot change while one model is up.
   */
  async modalities(): Promise<{ vision: boolean; audio: boolean; video: boolean }> {
    const none = { vision: false, audio: false, video: false }
    const loaded = this.current
    if (!loaded) return none
    if (this.modalityCache) return this.modalityCache
    try {
      const res = await fetch(`http://127.0.0.1:${loaded.port}/props`, {
        signal: AbortSignal.timeout(5000)
      })
      const json = (await res.json()) as { modalities?: Record<string, boolean> }
      this.modalityCache = {
        vision: !!json.modalities?.vision,
        audio: !!json.modalities?.audio,
        video: !!json.modalities?.video
      }
    } catch {
      // A server that will not answer /props is not one to send a video to either.
      this.modalityCache = none
    }
    return this.modalityCache
  }

  /**
   * The sampling defaults the running server applies to any field a request leaves out.
   *
   * llama-server reports them in `/props`, already including any recommended settings the model
   * file carries — which is what the parameters panel shows in a field nobody has set. Asked for
   * fresh each time, since it is one small local request. Null when nothing is loaded or the
   * server does not say.
   */
  async samplingDefaults(): Promise<Record<string, number> | null> {
    const loaded = this.current
    if (!loaded) return null
    try {
      const res = await fetch(`http://127.0.0.1:${loaded.port}/props`, { signal: AbortSignal.timeout(5000) })
      const json = (await res.json()) as { default_generation_settings?: { params?: Record<string, unknown> } }
      const out: Record<string, number> = {}
      for (const [key, value] of Object.entries(json.default_generation_settings?.params ?? {})) {
        if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
      }
      return out
    } catch {
      return null
    }
  }

  private buildArgs(model: ModelRecord, plan: FitPlan, port: number): string[] {
    const fmtGb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`
    // What decides llama.cpp's own allocations comes from one place, shared with the memory dry run.
    const args = [...placementArgs(model.path, model.arch, plan), '--host', '127.0.0.1', '--port', String(port), '--jinja']

    const pleBytes = model.arch?.pleBytes ?? 0
    // What this load will keep in system RAM; a per-layer embedding table stays file-backed.
    const residentHost = Math.max(0, plan.predictedHostBytes - pleBytes)
    const cacheRamMb = hostCacheBudgetMb(os.freemem(), residentHost, pleBytes)
    if (cacheRamMb > 0) args.push('--cache-ram', String(cacheRamMb))
    /*
     * Two different mechanisms, and which one applies depends on the architecture.
     *
     * `--cache-reuse` works by shifting the KV cache to line a new prefix up with a cached one.
     * That is only meaningful where the cache is sliceable, so it does nothing for a model with
     * recurrent layers -- a DeltaNet state has to be restored whole at a position, not cut at a
     * token -- and llama.cpp reports as much rather than doing it. Sending it anyway would be
     * noise in the log and a claim in this file that is not true.
     *
     * Hybrid models get context checkpoints instead, which is their only way back into the
     * middle of a conversation without reprocessing from zero. Thirty-two across a long session
     * is thin, and they cost host memory rather than VRAM.
     *
     * `--checkpoint-min-step` is deliberately left alone: ggml-org/llama.cpp#24055 reports
     * checkpoints being invalidated outright on hybrid models when it is set, and it is open.
     */
    const recurrent = (model.arch?.ssmLayers ?? 0) > 0
    if (!recurrent) {
      // 256 tokens is the chunk size the llama.cpp tutorials settle on: large enough not to churn
      // on fragments, small enough to catch the shared block an agent turn actually has.
      args.push('--cache-reuse', '256')
    } else if (cacheRamMb > 0) {
      args.push('--ctx-checkpoints', '64')
    }

    /*
     * Context past what the model was trained for, only when asked for explicitly.
     *
     * YaRN interpolates the rotary positions so the model can address a longer window than it
     * ever saw. It works, and it is not free: llama.cpp applies the scaling statically, at every
     * length, so a short prompt is also being fed positions the model was not trained on. The
     * long-context benchmarks are unkind here even before extension -- most models fall below
     * their own advertised effective length -- so this stays off unless someone turns it on.
     */
    const scale = ropeScale(model.arch, plan.contextLength)
    if (scale > 1) {
      logger.warn(
        'model',
        `context ${plan.contextLength.toLocaleString()} exceeds the trained ${(model.arch?.contextLength ?? 0).toLocaleString()}; ` +
          `YaRN scaling by ${scale.toFixed(2)}x. Quality past the trained length is not guaranteed.`
      )
    }
    args.push('--fit', 'off')

    /*
     * How the weights are read, and by how many threads.
     *
     * Memory mapping is llama.cpp's default and is the right one when the weights end up on the
     * GPU. It is the wrong one for an MoE model whose experts live in system RAM and are read on
     * every token: a mapped page the operating system has reclaimed turns into a fault and a disk
     * read in the middle of an answer. Loading them into ordinary memory avoids that, but only
     * when they genuinely fit, so it is asked for when the plan says so and left alone otherwise.
     *
     * The per-layer embedding table stays file-backed either way. It is the largest single thing
     * in a model like Qwen3.8-Flash-Next and only a few of its rows are read per token, so lazy
     * reads cost nothing and holding it in memory would cost tens of gigabytes.
     */
    const settings = loadSettings()
    if (settings.runtime.threads > 0) args.push('--threads', String(settings.runtime.threads))
    if (settings.runtime.threadsBatch > 0) args.push('--threads-batch', String(settings.runtime.threadsBatch))
    if (settings.runtime.repack === false) args.push('--no-repack')

    // A margin, because the figure is a prediction and the rest of the machine is still running.
    const fitsInRam = residentHost > 0 && residentHost * 1.15 < os.freemem()
    const loadMode = settings.runtime.loadMode === 'auto' ? (fitsInRam ? 'ram' : 'default') : settings.runtime.loadMode
    if (loadMode === 'ram') {
      args.push('--load-mode', 'none', '--lazy-mode', 'on')
      logger.info('model', `loading ${fmtGb(residentHost)} of weights into system RAM rather than mapping them`, {
        freeRam: os.freemem(),
        pleBytes
      })
    } else if (loadMode === 'mmap') {
      args.push('--load-mode', 'mmap')
    } else if (residentHost > 0) {
      logger.info('model', `memory-mapping weights: ${fmtGb(residentHost)} on the host, ${fmtGb(os.freemem())} RAM free`)
    }
    if (model.caps.mmprojPath) args.push('--mmproj', model.caps.mmprojPath)

    /*
     * Keep reasoning from every earlier turn in the rendered prompt, not just the latest.
     *
     * The app hands each past answer's thinking back; a template that knows how to render it
     * (Qwen's among them) still drops all but the most recent unless told otherwise. On a template
     * without the capability llama.cpp says so and carries on.
     */
    if (loadSettings().reasoning.preserve) args.push('--reasoning-preserve')

    /*
     * Diagnostics for the one class of bug that cannot be reasoned about from outside.
     *
     * When the server re-reads a conversation it has already seen, the cause is always that the
     * prompt it was given differs from the one it cached — and every attempt to guess where has
     * been wrong, because the difference lives in what this app sends rather than in anything
     * reproducible with a hand-written request. Two consecutive prompts on disk answer it in one
     * diff.
     *
     * Off unless asked for: the dump contains the whole conversation in clear text, which is not
     * something to write to disk by default.
     */
    if (process.env.LLMM_DEBUG_PROMPTS) {
      const dir = path.join(TOOL_OUTPUT_DIR, 'prompts')
      args.push('--log-prompts-dir', dir, '-lv', '4')
      logger.info('model', `prompt logging enabled, writing to ${dir}`)
    }

    /*
     * Speculative decoding, using the model's own multi-token-prediction head.
     *
     * The model proposes the next few tokens itself and then verifies them in the same pass, so
     * the output is identical to running without it — a wrong guess is discarded, not accepted.
     * That makes this unusual among speed settings in having no quality axis at all.
     *
     * Gated on the head actually being present rather than on configuration. A separate draft
     * model is the other way to do this and it has failure modes: a mismatched tokenizer, a
     * second file to keep in step, and its weights and cache competing for the memory that would
     * otherwise be context. A head that shipped inside this GGUF has none of those — either the
     * tensors are there or they are not, and `mtpLayers` is only set when both the metadata and
     * the tensors agree.
     */
    const specTypes: string[] = []
    /*
     * Or a head in its own file (Unsloth ships Flash-Next's that way), which the planner found and
     * charged to the primary device. Placement is the one measured fastest with the expert cache:
     * the head's experts and embedding table in system RAM, the rest on the GPU.
     */
    const sidecar =
      (model.arch?.mtpLayers ?? 0) === 0 &&
      typeof plan.draftModule === 'string' &&
      plan.draftModule !== '' &&
      fs.existsSync(plan.draftModule)
    if (((model.arch?.mtpLayers ?? 0) > 0 || sidecar) && (plan.draftMax ?? 0) > 0) {
      specTypes.push('draft-mtp')
      const draftMax = plan.draftMax ?? 3
      args.push('--spec-draft-n-max', String(sidecar ? Math.min(draftMax, SIDECAR_MAX_DRAFT) : draftMax))
      if (sidecar) args.push(...draftModuleArgs(plan.draftModule as string, plan.kvType, plan.kvTypeV ?? plan.kvType))
    }
    /*
     * Self-speculation from n-grams: drafts come from text already in the conversation, so it needs
     * no head and costs nothing when there is no match. It pays when the reply repeats what it has
     * read, such as a file being rewritten; on ordinary prose it rarely fires.
     */
    const ngram = loadSettings().speculative.ngram
    if (ngram === 'ngram-mod' || ngram === 'ngram-simple') specTypes.push(ngram)
    if (specTypes.length) args.push('--spec-type', specTypes.join(','))
    return args
  }

  /**
   * Load a model, replacing whatever was resident.
   *
   * Serialised by chaining onto the previous load rather than by checking a flag: the guard used
   * to be `if (this.starting) await it`, followed by an `await this.unload()` before `starting`
   * was assigned. Two callers arriving together — the desktop and a JIT load from the API server
   * — both saw a null `starting`, both awaited the unload, and both spawned. The second child
   * overwrote `this.child`, so the first was never killed: an orphaned llama-server holding a
   * model's worth of VRAM for the life of the machine.
   */
  async load(model: ModelRecord, plan: FitPlan, backend: Backend): Promise<LoadedModel> {
    const previous = this.starting
    const generation = this.generation
    const attempt = (async () => {
      await previous?.catch(() => undefined)
      return this.doLoad(model, plan, backend, generation)
    })()
    this.starting = attempt

    try {
      return await attempt
    } finally {
      if (this.starting === attempt) this.starting = null
    }
  }

  private async doLoad(model: ModelRecord, plan: FitPlan, backend: Backend, generation: number): Promise<LoadedModel> {
    const cancelled = (): Error => new Error('The model was unloaded while it was still starting.')
    if (generation !== this.generation) throw cancelled()
    await this.stopChild()
    if (generation !== this.generation) throw cancelled()

    const port = await freePort()
    // The last wait before a server exists: past this point an unload finds the child and kills it.
    if (generation !== this.generation) throw cancelled()
    const args = this.buildArgs(model, plan, port)

    /*
     * Saved states, when they are switched on.
     *
     * The server writes and reads them itself, into a folder it is given at start, so the
     * setting takes effect with the next load. The fingerprint is what a state has to match to
     * be loaded back: the same file, the same context and cache types, the same server build.
     */
    this.stateDir = null
    const stateDir = slotSaveFolder()
    if (stateDir) {
      try {
        fs.mkdirSync(stateDir, { recursive: true })
        args.push('--slot-save-path', stateDir)
        const stamp = (file: string): string => {
          try {
            const st = fs.statSync(file)
            return `${st.size}:${Math.round(st.mtimeMs)}`
          } catch {
            return 'missing'
          }
        }
        this.stateFingerprint = crypto
          .createHash('sha256')
          .update(
            JSON.stringify([
              model.path,
              stamp(model.path),
              plan.contextLength,
              plan.kvType,
              plan.kvTypeV ?? plan.kvType,
              model.caps.mmprojPath ?? null,
              stamp(llamaServerPath(backend))
            ])
          )
          .digest('hex')
        this.stateDir = stateDir
      } catch (err) {
        logger.warn('model', `conversation states cannot be kept in ${stateDir}`, err)
      }
    }

    // Test mode: swap in a stand-in server that speaks the same HTTP surface. Everything
    // above the process boundary — health polling, SSE parsing, tool-call accumulation,
    // timings, unload — runs unchanged; only the inference is fake. Guarded by an env var so
    // it can never engage in a normal run.
    const useMock = process.env.LLMM_MOCK_LLAMA === '1'
    const exe = useMock ? process.execPath : llamaServerPath(backend)

    // Said in words before anything is announced or spawned: a source checkout that never ran
    // `fetch-vendor` otherwise reached the user as a bare "spawn ... ENOENT".
    if (!useMock && !fs.existsSync(exe)) {
      throw new Error(missingComponentMessage(`The llama.cpp runtime (${backend})`, 'llama', exe))
    }

    this.emit('status', { phase: 'starting', model: model.filename, args })

    const spawnArgs = useMock ? [mockServerPath(), ...args] : args
    /*
     * The marker for pictures in a rendered prompt, pinned: llama.cpp otherwise picks a random one
     * each launch, and a conversation with pictures could then never be matched to its save.
     */
    const marker = { LLAMA_MEDIA_MARKER: MEDIA_MARKER }
    const env = useMock ? { ...childEnv(), ELECTRON_RUN_AS_NODE: '1', ...marker } : { ...childEnv(), ...runtimeEnv(plan), ...marker }

    const child = spawn(exe, spawnArgs, { windowsHide: true, env })
    this.child = child

    let stderr = ''
    let spawnFailure: Error | null = null
    const capture = (d: Buffer): void => {
      const text = d.toString()
      stderr += text
      if (stderr.length > 256 * 1024) stderr = stderr.slice(-128 * 1024)
      this.emit('log', text)
    }
    child.stderr?.on('data', capture)
    child.stdout?.on('data', capture)
    child.on('error', (err) => {
      // A process that could not be started never exits, so `exitCode` stays null and the health
      // poll had nothing to notice. A missing or unrunnable llama-server binary therefore looked
      // exactly like a slow load, for ten minutes, before failing with a timeout that said
      // nothing about the real cause.
      spawnFailure = err
      stderr += `\nspawn error: ${err.message}`
    })
    child.on('exit', (code, signal) => {
      /*
       * Cleared before the event, not after.
       *
       * The listener on this is synchronous and asks `llama.loaded` whether a model is still up
       * before telling the interface it is gone. Emitting first meant it was still set, the
       * condition never held, and the window kept showing a loaded model with an Unload button
       * for a server that no longer existed — the app and the machine disagreeing about whether
       * anything was running.
       */
      /*
       * Only while this child is still the current one.
       *
       * An unload that had to be forced resolves on its timer without waiting for the exit, so
       * this event can arrive after a newer server has been started. It then described a process
       * that was already replaced, and clearing the shared fields on its behalf dropped the new
       * server's handle — leaving it running with nothing in the app able to stop it.
       */
      const isCurrent = this.child === child
      const wasLoaded = isCurrent && this.current?.port === port
      if (wasLoaded) this.current = null
      if (isCurrent) {
        this.modalityCache = null
        this.lastShape = null
        this.child = null
      }
      const onPurpose = this.stoppedOnPurpose.has(child)

      /*
       * A server that dies leaves a record.
       *
       * Loads were logged and exits were not, so a crash left no trace whatsoever — the log
       * showed a model loading four times and never once stopping, and there was no way to find
       * out afterwards what had happened. The tail of stderr is where llama.cpp puts the reason,
       * an allocation failure above all.
       */
      if (onPurpose) {
        // An unload kills the server, which reports no exit code at all; that is not a crash.
        logger.info('model', `llama-server stopped (code ${code}, signal ${signal ?? 'none'})`, { model: model.filename })
      } else if (wasLoaded || code !== 0) {
        logger.warn('model', `llama-server exited (code ${code}, signal ${signal ?? 'none'})`, {
          model: model.filename,
          contextLength: plan.contextLength,
          stderr: stderr.slice(-4000)
        })
      }

      this.emit('status', { phase: 'exited', code })
    })

    try {
      await this.waitForHealth(port, child, () => stderr, () => spawnFailure)
    } catch (err) {
      // A load that fails takes its child with it. Left running, a server that came up but never
      // reported healthy would sit on the model's VRAM until the next load happened to unload it
      // — or forever, if the user gave up and tried something else.
      await this.stopChild()
      throw err
    }
    if (generation !== this.generation) {
      await this.stopChild()
      throw cancelled()
    }

    /*
     * A projector that failed to allocate is worse than one that failed to load.
     *
     * These messages appear during startup and are not fatal to llama.cpp, so the health check
     * passes and everything looks correct. The first image is what finds out — by which point
     * the failure is an access violation rather than an error anyone can act on.
     */
    const allocationFailure = /cudaMalloc failed: out of memory|failed to allocate .*buffer/i.exec(stderr)
    const visionUnavailable =
      model.caps.mmprojPath && allocationFailure
        ? 'The vision projector could not reserve the memory it needs at this context length, so images and video would crash the model. Load with a smaller context to use them.'
        : undefined
    if (visionUnavailable) {
      logger.warn('model', 'vision projector failed to allocate; media will be refused', {
        model: model.filename,
        contextLength: plan.contextLength,
        detail: allocationFailure?.[0]
      })
    }

    const loaded: LoadedModel = { model, plan, port, startedAt: Date.now(), visionUnavailable }
    this.current = loaded
    this.modalityCache = null
    this.lastShape = null
    this.emit('status', { phase: 'ready', model: model.filename, port })
    return loaded
  }

  private async waitForHealth(
    port: number,
    child: ChildProcess,
    stderr: () => string,
    spawnFailure: () => Error | null = () => null
  ): Promise<void> {
    const deadline = Date.now() + 10 * 60 * 1000 // big models genuinely take minutes
    while (Date.now() < deadline) {
      const failed = spawnFailure()
      if (failed) {
        throw new Error(`llama-server could not be started: ${failed.message}\n${stderr().slice(-2000)}`)
      }
      // A process ended by a signal (an unload's kill, above all) has a null exit code and only
      // `signalCode` set, which `exitCode !== null` alone took for a server still starting.
      if (child.exitCode !== null || child.signalCode !== null) {
        const how = child.exitCode !== null ? `code ${child.exitCode}` : `signal ${child.signalCode}`
        throw new Error(`llama-server exited with ${how}.\n${stderr().slice(-2000)}`)
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) return
      } catch {
        /* not up yet */
      }
      await sleep(500)
    }
    throw new Error('llama-server did not become healthy within 10 minutes')
  }

  /**
   * Stop the server, and any load that has not got as far as having one.
   *
   * A load still queued or between its steps has no child to kill, so it is cancelled through the
   * generation counter and waited for here: a quit that returned while it was in that window let
   * it go on to start a server nobody would ever stop.
   */
  async unload(): Promise<void> {
    this.generation++
    const pending = this.starting
    await this.stopChild()
    await pending?.catch(() => undefined)
  }

  /** Kill the running server, if there is one, and forget it. Does not cancel a load. */
  private async stopChild(): Promise<void> {
    const child = this.child
    if (!child) {
      this.current = null
      this.modalityCache = null
      this.lastShape = null
      return
    }
    this.child = null
    this.current = null
    this.modalityCache = null
    this.lastShape = null
    this.stoppedOnPurpose.add(child)
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      // Cleared when the child goes quietly, so a normal unload does not leave a four-second
      // timer holding the event loop open behind it — which on quit is four seconds of the
      // process refusing to exit.
      const force = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
        resolve()
      }, 4000)
      child.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      child.kill()
    })
  }

  private requestBody(opts: CompletionOptions, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      messages: opts.messages,
      stream,
      temperature: opts.temperature ?? DEFAULT_TEMPERATURE,
      top_p: opts.topP ?? DEFAULT_TOP_P,
      cache_prompt: true
    }
    /*
     * Progress frames are only useful while streaming, and only cost anything there.
     *
     * A server built before the field existed ignores it rather than rejecting the request, so
     * this needs no version check — the events simply never arrive and the UI never shows a bar.
     */
    if (stream) body.return_progress = true
    // The server's own count and speed on every frame, for the live tok/s while a reply is written.
    if (stream) body.timings_per_token = true
    /*
     * The rest of the sampling parameters, each only when set, so the model's own default applies
     * otherwise. Field names come from the same table the parameters panel is drawn from.
     */
    for (const field of SAMPLING_FIELDS) {
      if (field.key === 'temperature' || field.key === 'topP') continue
      const value = opts[field.key]
      if (value === undefined) continue
      // No limit is llama.cpp's default; a zero would ask for an empty reply.
      if (field.key === 'maxTokens' && value <= 0) continue
      body[field.serverKey] = value
    }
    if (opts.stop?.length) body.stop = opts.stop
    if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort
    if (opts.chatTemplateKwargs && Object.keys(opts.chatTemplateKwargs).length > 0) {
      body.chat_template_kwargs = opts.chatTemplateKwargs
    }
    // Sent under both names: the server has accepted `reasoning_budget` and `thinking_budget`
    // at different points, and an unrecognised field is ignored rather than rejected.
    if (opts.reasoningBudget !== undefined) {
      body.reasoning_budget_tokens = opts.reasoningBudget
      body.thinking_budget_tokens = opts.reasoningBudget
      body.reasoning_budget = opts.reasoningBudget
      body.thinking_budget = opts.reasoningBudget
    }
    if (opts.continueFinal) {
      body.add_generation_prompt = false
      body.continue_final_message = true
    }
    if (opts.grammar) body.grammar = opts.grammar
    if (opts.tools?.length) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters }
      }))
      body.tool_choice = opts.toolChoice ?? 'auto'
    }
    // Zero is a real limit to the server: it reads the prompt, samples once and stops.
    if (opts.processOnly) body.max_tokens = 0
    return body
  }

  /** A save asked for during a conversation's turn, waiting for its moment or running. */
  private turnSave: {
    key: string
    run: (at: TurnSaveMoment) => Promise<void>
    running: Promise<void> | null
    settle: (outcome: 'saved' | 'missed', err?: unknown) => void
  } | null = null
  /** The reply being streamed for a person right now, and how to stop it for a save. */
  private liveStream: { key: string; generating: boolean; toolStarted: boolean; finished: boolean; pause: () => void } | null = null

  /**
   * Save conversation `key` in the middle of its turn.
   *
   * llama-server will not save a slot while it is generating, so a reply being written is stopped
   * where it is, `run` saves (given the request that resumes the reply, which is exactly what the
   * server should hold), and the reply carries on from the same character as a continuation of
   * itself: whoever is reading the stream sees a pause, not a break. A call being written is never
   * cut, and nothing can be saved while a tool runs, so then it waits for the model's next words.
   * Resolves 'saved' once it has run, or 'missed' when the turn ended first (see missTurnSave);
   * rejects with whatever `run` threw.
   */
  saveDuringTurn(key: string, run: (at: TurnSaveMoment) => Promise<void>): Promise<'saved' | 'missed'> {
    if (this.turnSave) return Promise.reject(new Error('A save is already running.'))
    return new Promise((resolve, reject) => {
      this.turnSave = { key, run, running: null, settle: (outcome, err) => (err ? reject(err) : resolve(outcome)) }
      const live = this.liveStream
      if (live?.key === key && live.generating && !live.toolStarted && !live.finished) live.pause()
    })
  }

  /** The turn for `key` is over: a save still waiting for its moment will not get one here. */
  missTurnSave(key: string): void {
    const save = this.turnSave
    if (!save || save.key !== key || save.running) return
    this.turnSave = null
    save.settle('missed')
  }

  private async runTurnSave(at: TurnSaveMoment): Promise<void> {
    const save = this.turnSave
    if (!save || save.running) return
    const running = save.run(at)
    save.running = running.catch(() => undefined)
    try {
      await running
      save.settle('saved')
    } catch (err) {
      save.settle('saved', err)
    } finally {
      if (this.turnSave === save) this.turnSave = null
    }
  }

  /**
   * Streaming completion yielding typed events.
   *
   * llama.cpp streams tool calls as incremental `delta.tool_calls` fragments, with the
   * arguments arriving as a partial JSON string across many frames — so fragments are
   * accumulated per index and only parsed once the stream ends.
   *
   * A person's reply can be stopped part way for a save (see saveDuringTurn) and is then resumed
   * with `continueFinal`, in the same stream: the server, given the conversation with the reply so
   * far as its final message, carries on from where it stopped, and only the new text comes back.
   */
  async *streamEvents(opts: CompletionOptions): AsyncGenerator<StreamEvent, void, unknown> {
    // A save during this turn has the server; the next step waits for it.
    while (this.turnSave?.running) await this.turnSave.running
    const key = opts.cacheKey
    const pausable = !!key && !opts.background && !opts.processOnly
    // What this reply has written, across any pauses: the final message a resumption continues.
    let content = ''
    let reasoning = ''
    const last = opts.messages.at(-1)
    const prefill =
      opts.continueFinal && last?.role === 'assistant'
        ? { content: textOf(last.content), reasoning: last.reasoning_content ?? '' }
        : { content: '', reasoning: '' }
    let current = opts
    for (;;) {
      const pauser = new AbortController()
      let paused = false
      const live = {
        key: key ?? '',
        generating: false,
        toolStarted: false,
        // Set once the reply's finish event is out. A reply that is complete is not paused: there
        // is nothing to continue, and the save is answered 'missed' when the turn ends.
        finished: false,
        pause: () => {
          if (live.finished) return
          paused = true
          pauser.abort()
        }
      }
      if (pausable) this.liveStream = live
      try {
        const signal = opts.signal ? AbortSignal.any([opts.signal, pauser.signal]) : pauser.signal
        for await (const ev of this.streamOnce({ ...current, signal })) {
          if (ev.type === 'text') {
            content += ev.text
            live.generating = true
          } else if (ev.type === 'reasoning') {
            reasoning += ev.text
            live.generating = true
          } else if (ev.type === 'tool_call_partial' || ev.type === 'tool_call') {
            live.toolStarted = true
          } else if (ev.type === 'finish') {
            live.finished = true
          }
          yield ev
          // A save asked for before the model had started writing: its first word is the moment.
          if (pausable && !paused && this.turnSave?.key === key && !this.turnSave.running && live.generating && !live.toolStarted && !live.finished) live.pause()
        }
      } catch (err) {
        if (!paused || opts.signal?.aborted) throw err
      } finally {
        if (this.liveStream === live) this.liveStream = null
      }
      if (!paused || opts.signal?.aborted) return
      // Stopped for a save: the request that resumes the reply is what the server should hold.
      const reply = { content: prefill.content + content, reasoning: prefill.reasoning + reasoning }
      const messages = [...opts.messages]
      if (opts.continueFinal && messages.at(-1)?.role === 'assistant') messages.pop()
      messages.push({ role: 'assistant', content: reply.content, ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}) })
      current = { ...opts, messages, continueFinal: true }
      await this.runTurnSave({ resume: current, reply })
      if (opts.signal?.aborted) return
    }
  }

  /** One request's stream: what streamEvents runs, once, or again after a pause. */
  private async *streamOnce(opts: CompletionOptions): AsyncGenerator<StreamEvent, void, unknown> {
    const loaded = this.current
    if (!loaded) throw new Error('No model is loaded')

    const startedAt = Date.now()
    let ttft: number | null = null
    let completionTokens = 0
    let promptTokens = 0

    /*
     * Context accounting, kept apart from the timing counters above.
     *
     * `generatedTokens` includes reasoning, which `completionTokens` deliberately does not —
     * that one feeds tokens-per-second and time-to-first-token, where mixing in thinking would
     * change what those numbers mean. Context does not care why a token exists, only that it is
     * taking up room.
     */
    const maxContext = loaded.plan.contextLength
    let generatedTokens = 0
    let contextSentAt = 0
    let speedSentAt = 0
    /** At most twice a second: often enough to look live, rarely enough not to flood the bridge. */
    const CONTEXT_INTERVAL_MS = 500

    // Anything a person is waiting for goes ahead of work done to save them waiting later.
    if (!opts.background) await this.preemptIdle()

    const shape = shapeOf(opts)
    const previous = this.lastShape
    // What the server held before this request, with a read-ahead's stand-in message left out.
    const previousBase =
      previous && this.lastWasReadAhead ? { ...previous, messages: previous.messages.slice(0, -1) } : null
    this.lastShape = shape
    this.lastWasReadAhead = !!opts.processOnly
    /** Prompt tokens the server took from its cache; known from the first progress frame. */
    let reusedTokens: number | null = null

    const res = await fetch(`http://127.0.0.1:${loaded.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(this.requestBody(opts, true)),
      signal: opts.signal
    })
    if (!res.ok || !res.body) {
      throw new Error(`Completion failed: HTTP ${res.status} ${await res.text().catch(() => '')}`)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    // index -> accumulating call
    const pending = new Map<number, { id: string; name: string; args: string }>()

    /** Indices already reported as in progress, so a new call is always announced at once. */
    const announcedCalls = new Set<number>()
    let lastPartialAt = 0
    /** Set once the server says the reply is over, by a finish reason or [DONE]. */
    let finished = false
    /** Fast enough to look like typing, slow enough not to flood the bridge. */
    const PARTIAL_INTERVAL_MS = 120

    const flushCalls = function* (): Generator<StreamEvent> {
      for (const [, c] of pending) {
        let parsed: Record<string, unknown> = {}
        let invalid: string | undefined
        try {
          parsed = c.args.trim() ? (JSON.parse(c.args) as Record<string, unknown>) : {}
        } catch (err) {
          // Grammar-constrained output should not land here, but a template-native handler can
          // still emit something unparsable. Running the tool with no arguments told the model
          // only that a path or a command was missing; saying what was wrong lets it fix the call.
          invalid = `${errorMessage(err)} — received: ${c.args.slice(0, 400)}`
        }
        yield { type: 'tool_call', call: { id: c.id, name: c.name, args: parsed, ...(invalid ? { invalid } : {}) } }
      }
      pending.clear()
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (payload === '[DONE]') {
            finished = true
            yield* flushCalls()
            this.lastTimings = finalise(startedAt, ttft, completionTokens, promptTokens)
            return
          }

          let json: {
            choices?: {
              delta?: {
                content?: string
                reasoning_content?: string
                tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
              }
              finish_reason?: string
            }[]
            usage?: { prompt_tokens?: number; completion_tokens?: number }
            error?: { message?: string } | string
            prompt_progress?: { total?: number; cache?: number; processed?: number; time_ms?: number }
            timings?: { predicted_n?: number; predicted_per_second?: number; draft_n?: number; draft_n_accepted?: number }
          }
          try {
            json = JSON.parse(payload)
          } catch {
            // Lines are split on newlines before they get here, so this is a malformed line, not a
            // frame still arriving; it carries nothing to use and is skipped.
            continue
          }

          if (json.error) {
            const detail = typeof json.error === 'string' ? json.error : (json.error.message ?? JSON.stringify(json.error))
            throw new ServerStreamError(detail)
          }

          /*
           * The server's own decode speed, from the reply's last frame.
           *
           * Exact, where the app's figure is characters over four against wall time including
           * thinking. Kept per plan so the next plan's speed comes from what this machine did.
           * Not for work done in the background, which is not what anyone waits for.
           */
          const t = json.timings
          /*
           * Every frame carries the server's timings now. While the reply is being written they are
           * the live reading; the last frame's (the one that says why it finished) is the record.
           */
          if (t && !opts.background && (t.predicted_n ?? 0) >= 4 && (t.predicted_per_second ?? 0) > 0 && Date.now() - speedSentAt >= 400) {
            speedSentAt = Date.now()
            yield { type: 'speed', tokensPerSecond: t.predicted_per_second ?? 0, tokens: t.predicted_n ?? 0 }
          }
          const lastFrame = !!json.choices?.[0]?.finish_reason
          if (t && lastFrame && !opts.background && !opts.processOnly && (t.predicted_n ?? 0) >= 32 && (t.predicted_per_second ?? 0) > 0) {
            this.emit('decodeSpeed', {
              tokensPerSecond: t.predicted_per_second,
              tokens: t.predicted_n,
              draft: t.draft_n ?? 0,
              accepted: t.draft_n_accepted ?? 0
            })
          }

          /*
           * Progress frames arrive before generation and carry no delta, so they are read
           * before the choice is looked at rather than inside it.
           *
           * `processed` is clamped to `total` because the server counts a cached prefix as
           * processed the moment it is reused, which can briefly overshoot on a follow-up turn.
           */
          const pp = json.prompt_progress
          if (pp && typeof pp.total === 'number' && pp.total > 0) {
            const processed = Math.max(0, Math.min(pp.processed ?? 0, pp.total))
            yield {
              type: 'prompt_progress',
              processed,
              total: pp.total,
              cached: pp.cache ?? 0,
              percent: Math.round((processed / pp.total) * 100)
            }
            if (reusedTokens === null) {
              reusedTokens = pp.cache ?? 0
              this.reportReuse(previous, shape, reusedTokens, pp.total, !!opts.processOnly, previousBase)
            }
            /*
             * The prompt total is the context this turn starts from, and it is known here —
             * before a single token has been generated. Reporting it now means the reading is
             * right from the beginning of a turn rather than catching up at the end of one.
             */
            if (pp.total !== promptTokens) {
              promptTokens = pp.total
              contextSentAt = Date.now()
              yield { type: 'context', used: promptTokens + generatedTokens, max: maxContext }
            }
          }

          const choice = json.choices?.[0]
          const delta = choice?.delta

          if (delta?.reasoning_content) {
            // Thinking counts towards time-to-first-token: it is the model working, and a
            // reasoning model can spend a long time here before any answer appears.
            if (ttft === null) ttft = Date.now() - startedAt
            generatedTokens += estimateTokens(delta.reasoning_content)
            yield { type: 'reasoning', text: delta.reasoning_content }
            if (Date.now() - contextSentAt >= CONTEXT_INTERVAL_MS) {
              contextSentAt = Date.now()
              yield { type: 'context', used: promptTokens + generatedTokens, max: maxContext }
            }
          }

          if (delta?.content) {
            if (ttft === null) ttft = Date.now() - startedAt
            const n = estimateTokens(delta.content)
            completionTokens += n
            generatedTokens += n
            yield { type: 'text', text: delta.content }
            if (Date.now() - contextSentAt >= CONTEXT_INTERVAL_MS) {
              contextSentAt = Date.now()
              yield { type: 'context', used: promptTokens + generatedTokens, max: maxContext }
            }
          }

          if (delta?.tool_calls) {
            for (const frag of delta.tool_calls) {
              const idx = frag.index ?? 0
              const existing = pending.get(idx) ?? { id: frag.id ?? `call_${idx}`, name: '', args: '' }
              if (frag.id) existing.id = frag.id
              if (frag.function?.name) existing.name += frag.function.name
              if (frag.function?.arguments) existing.args += frag.function.arguments
              pending.set(idx, existing)

              /*
               * Report the call as it is being written, not only once it is finished.
               *
               * Immediately when a call first appears, because knowing *which* tool is about to
               * run is the most useful thing here and it is known from the first fragment. After
               * that on a throttle: arguments arrive a few characters at a time, and forwarding
               * every fragment would put hundreds of messages across the bridge to animate a
               * line of text.
               */
              const now = Date.now()
              const isNew = !announcedCalls.has(idx)
              if (isNew || now - lastPartialAt >= PARTIAL_INTERVAL_MS) {
                announcedCalls.add(idx)
                lastPartialAt = now
                yield { type: 'tool_call_partial', index: idx, name: existing.name, args: existing.args }
              }
            }
          }

          if (json.usage) {
            promptTokens = json.usage.prompt_tokens ?? promptTokens
            generatedTokens = json.usage.completion_tokens ?? generatedTokens
            yield {
              type: 'usage',
              promptTokens,
              completionTokens: json.usage.completion_tokens ?? completionTokens
            }
            contextSentAt = Date.now()
            yield { type: 'context', used: promptTokens + generatedTokens, max: maxContext }
          }

          if (choice?.finish_reason) {
            finished = true
            yield* flushCalls()
            yield { type: 'finish', reason: choice.finish_reason }
          }
        }
      }
      // A stream that just stops, with no finish reason and no [DONE], was cut off rather than ended.
      if (!finished && !opts.signal?.aborted) {
        throw new ServerStreamError('the server closed the connection before the reply was finished')
      }
      yield* flushCalls()
      // Prompt tokens carried through here too. A stream that ends by the body simply closing —
      // rather than with an explicit [DONE] — took the other branch, which omitted the argument
      // and reported prompt_tokens as zero to every client that reads usage.
      this.lastTimings = finalise(startedAt, ttft, completionTokens, promptTokens)
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* already closed */
      }
    }
  }

  /**
   * Say how much of a prompt was read and how much was reused, and why when a lot was read.
   *
   * Reported as soon as the server says how much it kept, which is before it has read the rest:
   * the explanation is most useful during the wait it explains.
   */
  private reportReuse(
    previous: SentShape | null,
    shape: SentShape,
    reused: number,
    total: number,
    warming: boolean,
    readAheadBase: SentShape | null
  ): void {
    const read = Math.max(0, total - reused)
    const what = warming ? 'warming' : 'prompt'
    if (!isLargeReread(read, total)) {
      logger.info('prompt', `${what}: read ${read} of ${total} tokens, ${reused} reused`, { key: shape.key })
      return
    }
    /*
     * Two long reads are nobody's fault and are not a reading-again.
     *
     * A conversation's first message has nothing before it to have been read. And a message sent
     * while the conversation was still being read ahead finds only part of it done: the first
     * release of this reported exactly that as the user's message having been sent differently,
     * which was true of the stand-in and told them nothing.
     */
    const firstTurn = !shape.messages.some((m) => m.startsWith('assistant\u0002'))
    const unfinished = !!readAheadBase && extendsPrevious(readAheadBase, shape)
    if (unfinished || (firstTurn && !warming)) {
      const note = unfinished ? 'it was still being read ahead when this was sent' : 'the first message of a conversation'
      logger.info('prompt', `${what}: read ${read} of ${total} tokens, ${reused} reused: ${note}`, { key: shape.key })
      if (unfinished && !firstTurn && !warming) {
        this.emit('reread', { read, reused, total, reason: 'the conversation was still being read in when the message was sent', key: shape.key })
      }
      return
    }
    const why = explainReread(previous, shape)
    const report: RereadReport = { read, reused, total, reason: why.reason, detail: why.detail, key: shape.key }
    logger.warn('prompt', `${what}: read ${read} of ${total} tokens, ${reused} reused: ${why.reason}`, {
      key: shape.key,
      detail: why.detail
    })
    // Warming is the app reading ahead on purpose; only a wait someone sat through is worth a notice.
    if (!warming) this.emit('reread', report)
  }

  /** Text-only stream, for plain chat where tool calls are not wanted. */
  async *stream(opts: CompletionOptions): AsyncGenerator<string, void, unknown> {
    for await (const ev of this.streamEvents(opts)) {
      if (ev.type === 'text') yield ev.text
    }
  }

  async complete(opts: CompletionOptions): Promise<string> {
    let out = ''
    for await (const chunk of this.stream(opts)) out += chunk
    return out
  }

  /**
   * Like `complete`, but also surfaces tool calls and thinking instead of discarding them.
   *
   * `complete`/`stream` exist for plain-chat callers that only want text; API clients that pass
   * `tools` need the calls themselves, which only `streamEvents` carries.
   *
   * Reasoning is accumulated separately rather than folded into `text`. llama.cpp runs with
   * `--reasoning-format deepseek`, which strips thinking out of the answer and returns it as
   * `reasoning_content` — so appending it to the text would put the model's working inside its
   * reply, which is exactly what that flag exists to prevent. Callers that do not want it can
   * ignore the field; the one that dropped it had no way to offer it at all.
   */
  async completeFull(
    opts: CompletionOptions
  ): Promise<{ text: string; reasoning: string; toolCalls: StreamedToolCall[] }> {
    let text = ''
    let reasoning = ''
    const toolCalls: StreamedToolCall[] = []
    for await (const ev of this.streamEvents(opts)) {
      if (ev.type === 'text') text += ev.text
      else if (ev.type === 'reasoning') reasoning += ev.text
      else if (ev.type === 'tool_call') toolCalls.push(ev.call)
    }
    return { text, reasoning, toolCalls }
  }

  /** Embeddings via the same server; used by RAG when the embedding model is loaded. */
  async embed(texts: string[], port?: number): Promise<number[][]> {
    const target = port ?? this.current?.port
    if (!target) throw new Error('No model is loaded for embeddings')
    const res = await fetch(`http://127.0.0.1:${target}/v1/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: texts }),
      // A server that has wedged would otherwise hang ingestion for the life of the process,
      // with no error and nothing to cancel.
      signal: AbortSignal.timeout(5 * 60 * 1000)
    })
    if (!res.ok) throw new Error(`Embeddings failed: HTTP ${res.status}`)
    const json = (await res.json()) as { data: { embedding: number[] }[] }
    return json.data.map((d) => d.embedding)
  }

  /**
   * The loaded model's own count of a request, or null when it cannot be had.
   *
   * What the context meter reads, so any size shown beside it is the same kind of number. Bounded:
   * a server that does not answer costs the caller `COUNT_TIMEOUT_MS`, never the turn.
   */
  async countRequest(req: CountableRequest, signal?: AbortSignal): Promise<RequestCount | null> {
    const loaded = this.current
    if (!loaded) return null
    // Not AbortSignal.any with AbortSignal.timeout: it holds the timer weakly, so a collection could
    // drop it and leave the count with no bound (see stop-or-timeout.ts).
    const scope = stopOrTimeoutScope(signal, COUNT_TIMEOUT_MS)
    try {
      return await countRequest(`http://127.0.0.1:${loaded.port}`, req, scope.signal)
    } catch {
      return null
    } finally {
      scope.release()
    }
  }

  /** The loaded model's count of a text on its own, or null. */
  async countText(text: string, signal?: AbortSignal): Promise<number | null> {
    const loaded = this.current
    if (!loaded) return null
    const scope = stopOrTimeoutScope(signal, COUNT_TIMEOUT_MS)
    try {
      return await countText(`http://127.0.0.1:${loaded.port}`, text, scope.signal)
    } catch {
      return null
    } finally {
      scope.release()
    }
  }

  /** Ask the server how many tokens a string costs — used for compaction decisions. */
  async tokenCount(text: string): Promise<number> {
    const loaded = this.current
    if (!loaded) return estimateTokens(text)
    try {
      const res = await fetch(`http://127.0.0.1:${loaded.port}/tokenize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
        // Falls back to the estimate below, so a server that does not answer costs seconds, not the turn.
        signal: AbortSignal.timeout(10_000)
      })
      if (!res.ok) return estimateTokens(text)
      const json = (await res.json()) as { tokens: number[] }
      return json.tokens.length
    } catch {
      return estimateTokens(text)
    }
  }
}

function finalise(startedAt: number, ttft: number | null, completionTokens: number, promptTokens = 0): Timings {
  const totalMs = Date.now() - startedAt
  const genMs = ttft === null ? totalMs : Math.max(1, totalMs - ttft)
  return {
    ttftMs: ttft,
    totalMs,
    promptTokens,
    completionTokens,
    tokensPerSecond: completionTokens > 0 ? (completionTokens / genMs) * 1000 : 0
  }
}

/** The longest one count of a request may take: a quick compact makes six at once, and none may hold the dialog up. */
const COUNT_TIMEOUT_MS = 8000

/** Rough token estimate for when the server cannot be asked. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export const llama = new LlamaRuntime()
