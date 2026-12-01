/**
 * Settings store. Plain JSON in %APPDATA% — small, inspectable, and trivially backed up.
 * Reads are merged over defaults so a settings file written by an older build never
 * leaves a new field undefined.
 */

import fs from 'node:fs'
import path from 'node:path'
import type { AppSettings } from '@shared/types'
import { APPDATA_DIR, SETTINGS_FILE } from './paths'
import { DEFAULT_SAMPLING } from '../../shared/sampling'
import { sanitizeModelDirs } from '../models/roots'

export const DEFAULT_SETTINGS: AppSettings = {
  modelsDir: null,
  extraModelDirs: [],
  hfToken: null,
  autoFit: {
    minKvType: 'q4_0',
    preferredKvType: 'q8_0',
    targetContext: 65536,
    /*
     * As much as the model was trained for, rather than a fixed 131,072.
     *
     * This was the real ceiling on every load: a model trained to 262,144 was planned at half its
     * context however much VRAM was free, because the ideal never asked for more. The planner
     * caps at the trained length on its own, so a large number here means "as much as the model
     * and the card allow" rather than "as much as possible at any cost" — it will not trade cache
     * precision for length.
     */
    /*
     * Back to a figure that is known to load, after 1.2.0 raised it to "whatever the model was
     * trained for" and produced plans that did not.
     *
     * The ceiling was never the only thing holding context down. The engine's compute-buffer
     * estimate under-counts the prompt-processing buffers by roughly a gigabyte per device --
     * `logits` was sized for one token where llama.cpp reserves a row per token of the physical
     * batch -- and it models the embedding and output tensors as split across devices where
     * llama.cpp places them whole. Raising the ceiling on top of that produced 165,376 tokens on
     * a machine that could not allocate it, and the load failed outright.
     *
     * 131,072 is what this hardware has been running. It goes back until the estimate is right,
     * because a context that will not load is worse than a smaller one that will.
     */
    idealContext: 131072,
    headroomMb: 768,
    /*
     * Plan past the trained length using rope scaling. Off deliberately.
     *
     * It works, and llama.cpp applies the scaling at every length rather than only past the
     * trained one, so short prompts are affected too. Long-context evaluations also find most
     * models degrading before their advertised limit, so extending past a *trained* 262,144 is
     * buying something the model was already struggling to deliver.
     */
    allowRopeScaling: false
  },
  /*
   * Speculative decoding, using a model's own multi-token-prediction head.
   *
   * On by default, which is unusual for a performance setting and is the point: the model
   * proposes its own next few tokens and verifies them in the same pass, so a wrong guess is
   * discarded rather than accepted and the output is identical either way. There is no quality
   * axis to trade against.
   *
   * It also costs nothing to have on. The head ships inside the model file and is already
   * loaded; models without one simply do not get the flag, which is checked against the tensors
   * rather than assumed. Nothing to configure means nothing to configure wrongly.
   */
  speculative: {
    enabled: true,
    /**
     * How many tokens to draft ahead.
     *
     * Three is llama.cpp's default and a sensible one: each guess is nearly free, but a wrong
     * guess discards everything after it, so drafting far ahead pays less than it looks on
     * anything but very predictable text.
     */
    nMax: 3,
    /*
     * Drafts from text already in the conversation. Off by default: same answers and 3.7x faster on a
     * file rewrite on one GPU, but with the expert cache split over two GPUs its long drafts skip the
     * cache and copy experts between cards, which measured slower (25 against 32 tokens/s).
     */
    ngram: 'off'
  },
  reasoning: {
    /*
     * On, because the model forgetting its own earlier reasoning is the surprising behaviour.
     *
     * Past turns' thinking was dropped from everything sent back to the model, so it could not
     * refer to why it had decided something two messages ago. The cost is context: thinking is
     * often longer than the answer, and it now stays in the window.
     */
    preserve: true
  },
  agent: {
    enabled: true,
    planMode: false,
    compaction: 'auto-compact',
    summarizer: { enabled: false, modelId: null, placement: 'auto' },
    maxToolCallsPerTurn: 50,
    commandTimeoutMs: 120000,
    hardBlocksDisabled: false,
    remoteToolsEnabled: false
  },
  ultra: {
    // Three is the smallest count where a majority can form and the synthesis pass has
    // something to compare rather than merely arbitrate.
    samples: 3,
    thinkingFactor: 2.5,
    maxContinuations: 4
  },
  downloads: {
    connections: 8,
    version: 2
  },
  runtime: {
    loadMode: 'auto',
    threads: 0,
    threadsBatch: 0,
    keepInstructions: true,
    pinThreads: 'spread',
    // -1 sizes it to the VRAM the plan leaves; see autoExpertCache in autofit/engine.ts.
    expertCache: -1,
    repack: true,
    batchSize: 0,
    ubatchSize: 0,
    warmConversations: true,
    // On: coming back to a conversation is a file read rather than reading it all again.
    stateCache: { enabled: true, budgetGb: 20, folder: '', version: 2 }
  },
  generation: {
    systemPrompt: '',
    sampling: { ...DEFAULT_SAMPLING, stop: [] }
  },
  video: {
    /*
     * How to spend the context window a video is allowed.
     *
     * Frames cost tokens by area, so this is a straight trade: smaller frames buy more of them.
     * 'motion' favours temporal resolution — many small frames, for following what happens;
     * 'detail' favours legibility — fewer large frames, for reading text on screen. The frame
     * count is derived from the model's actual window rather than fixed, so a larger context
     * automatically buys a longer video rather than the same sixteen frames.
     */
    detail: 'balanced',
    /** Share of the context window a single video may occupy. */
    contextShare: 0.45,
    /**
     * Ceiling on how often the video is sampled, whatever the budget could otherwise afford.
     *
     * Qwen3-VL is trained and evaluated between two and four frames a second, and the sampling
     * literature puts the practical default at one to two. Past that the extra frames are
     * near-duplicates paying full price.
     */
    maxFps: 2,
    /**
     * How large the video track is relative to a full frame.
     *
     * Below 1 the clip is sent reduced and full-size stills are sent alongside it for the moments
     * that changed; at 1 the clip carries the detail itself and the stills are dropped as
     * redundant. Reducing it buys frame rate and costs legibility.
     */
    trackScale: 1,
    /** Share of the budget reserved for those stills, when the track is reduced. */
    stillShare: 0.3,
    /** Drop frames that are near-copies of the one before them. */
    dropDuplicates: true,
    /** Crop away the part of the frame that never changes across the clip. */
    cropStatic: true
  },
  server: {
    enabled: false,
    port: 1234,
    apiKey: null,
    jitLoad: true
  },
  remote: {
    enabled: false,
    mode: 'tunnel',
    domain: null
  },
  ui: {
    closeAction: 'ask'
  },
  /*
   * In memory by default, so what a chat's model works on never reaches a disk and is gone when the
   * app closes. Half an hour unused is long enough to come back to a video after a break, and short
   * enough that a forgotten one does not hold memory all evening.
   */
  scratchpad: {
    location: 'memory',
    folder: '',
    idleMinutes: 30
  }
}

/** Deep-merge stored settings over defaults so missing keys are filled, not undefined. */
function merge<T>(base: T, override: unknown): T {
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return base
  const out = { ...base } as Record<string, unknown>
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    const b = (base as Record<string, unknown>)[k]
    if (b !== null && typeof b === 'object' && !Array.isArray(b)) out[k] = merge(b, v)
    else if (v !== undefined) out[k] = v
  }
  return out as T
}

/**
 * Numeric settings that other code does arithmetic or comparisons on, with the range each is
 * only ever allowed to hold.
 *
 * The settings file is plain JSON that a person can edit, and until recently the UI wrote to it
 * on every keystroke through `Number(input.value)` — so an empty box stored 0 and a lone minus
 * sign stored NaN, which `JSON.stringify` writes as `null`. `maxToolCallsPerTurn` is the one
 * that bites: the agent loop is `while (calls < max)`, and both `0 < 0` and `0 < null` are
 * false, so the agent answered nothing at all and said nothing about why.
 *
 * Clamped on read rather than only on write, because a file that already holds a bad value has
 * to heal itself — a fix in the UI does nothing for the install that already broke.
 */
const NUMERIC_BOUNDS: { path: [keyof AppSettings, string]; min: number; max: number }[] = [
  { path: ['autoFit', 'targetContext'], min: 512, max: 10_000_000 },
  { path: ['autoFit', 'idealContext'], min: 512, max: 10_000_000 },
  { path: ['autoFit', 'headroomMb'], min: 0, max: 65_536 },
  { path: ['agent', 'maxToolCallsPerTurn'], min: 1, max: 1000 },
  { path: ['scratchpad', 'idleMinutes'], min: 1, max: 1440 },
  { path: ['agent', 'commandTimeoutMs'], min: 1000, max: 3_600_000 },
  { path: ['ultra', 'samples'], min: 1, max: 8 },
  { path: ['ultra', 'maxContinuations'], min: 0, max: 20 },
  // 65534, not 65535: the remote web server listens on server.port + 1.
  { path: ['server', 'port'], min: 1, max: 65_534 },
  { path: ['downloads', 'connections'], min: 1, max: 16 },
  { path: ['runtime', 'threads'], min: 0, max: 256 },
  { path: ['runtime', 'threadsBatch'], min: 0, max: 256 },
  { path: ['runtime', 'expertCache'], min: -1, max: 512 },
  { path: ['runtime', 'batchSize'], min: 0, max: 65_536 },
  { path: ['runtime', 'ubatchSize'], min: 0, max: 65_536 },
  // A video may not take the whole window: the question about it has to fit too.
  { path: ['video', 'contextShare'], min: 0.05, max: 0.8 },
  // Below a quarter frame per second a two-minute clip is eight pictures; above four the model
  // is outside the range it was trained on.
  { path: ['video', 'maxFps'], min: 0.25, max: 4 },
  // A quarter-size track is already a sixteenth of the pixels; smaller is not legible.
  { path: ['video', 'trackScale'], min: 0.25, max: 1 },
  { path: ['video', 'stillShare'], min: 0, max: 0.6 }
]

function clampNumerics(settings: AppSettings): AppSettings {
  const store = settings as unknown as Record<string, Record<string, unknown>>
  const defaults = DEFAULT_SETTINGS as unknown as Record<string, Record<string, unknown>>

  for (const { path: [section, key], min, max } of NUMERIC_BOUNDS) {
    const value = store[section as string]?.[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) continue
    const fallback =
      typeof value === 'number' && Number.isFinite(value)
        ? Math.min(max, Math.max(min, Math.round(value)))
        : defaults[section as string][key]
    if (store[section as string]) store[section as string][key] = fallback
  }
  return settings
}

/**
 * Lists the scanner walks, checked on read for the same reason the numbers are clamped: a
 * hand-edited file holding a string, a number or a relative path must not reach the library scan.
 */
function sanitizeLists(settings: AppSettings): AppSettings {
  settings.extraModelDirs = sanitizeModelDirs(settings.extraModelDirs)
  return settings
}

/*
 * Connections per download were 4, with no control for them anywhere, so a stored 4 is the old
 * default rather than anybody's choice. One HuggingFace connection measured about 15 MB/s here,
 * which left a gigabit line more than half idle. Raised once and marked, so a value chosen later
 * is left alone.
 */
function migrateDownloads(s: AppSettings, raw: { downloads?: { version?: number } } | null): AppSettings {
  if (raw?.downloads?.version === 2) return s
  return {
    ...s,
    downloads: {
      ...s.downloads,
      connections: Math.max(s.downloads.connections, DEFAULT_SETTINGS.downloads.connections),
      version: 2
    }
  }
}

/*
 * Keeping conversations ready on disk was off by default until it learned to save at quiet moments
 * and survive a crash part way through a save. A stored "off" from before then is the old default,
 * not anybody's choice, so it is switched on once and marked; turned off again later, it stays off.
 */
function migrateStateCache(s: AppSettings, raw: { runtime?: { stateCache?: { version?: number } } } | null): AppSettings {
  if (raw?.runtime?.stateCache?.version === 2) return s
  return { ...s, runtime: { ...s.runtime, stateCache: { ...s.runtime.stateCache, enabled: true, version: 2 } } }
}

let cache: AppSettings | null = null

export function loadSettings(): AppSettings {
  if (cache) return cache
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    cache = migrateStateCache(migrateDownloads(sanitizeLists(clampNumerics(merge(DEFAULT_SETTINGS, raw))), raw), raw)
  } catch (err) {
    // A missing file is a first run and needs no comment. Anything else — a truncated or
    // hand-edited file that no longer parses — would be overwritten by the next save, taking
    // whatever the person had configured with it, so the unreadable file is kept beside it.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      try {
        const kept = `${SETTINGS_FILE}.corrupt-${Date.now()}`
        fs.copyFileSync(SETTINGS_FILE, kept)
        console.error(`[settings] ${SETTINGS_FILE} could not be read (${(err as Error)?.message}); kept a copy at ${kept} and started from defaults`)
      } catch (copyErr) {
        console.error(`[settings] ${SETTINGS_FILE} could not be read and could not be copied aside:`, copyErr)
      }
    }
    cache = structuredClone(DEFAULT_SETTINGS)
  }
  return cache
}

export function saveSettings(next: AppSettings): void {
  fs.mkdirSync(APPDATA_DIR, { recursive: true })
  const tmp = path.join(APPDATA_DIR, `.settings.${process.pid}.tmp`)
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, SETTINGS_FILE) // atomic-ish; avoids a truncated file on crash
  } catch (err) {
    // A failed save leaves no half-written temp file, and the live settings stay what is on disk:
    // the caller sees the error and rolls its form back, so the main process must not keep
    // running on a value the person was told did not save.
    try {
      fs.rmSync(tmp, { force: true, recursive: true })
    } catch {
      /* best effort */
    }
    throw err
  }
  cache = next
}

export function patchSettings(patch: Partial<AppSettings>): AppSettings {
  // Clamped on the way in as well as on the way out, so a caller that is not the settings UI —
  // the API server, a remote session, a hand-edited file reloaded — cannot store a value the
  // rest of the app will trip over.
  const next = sanitizeLists(clampNumerics(merge(loadSettings(), patch)))
  saveSettings(next)
  return next
}
