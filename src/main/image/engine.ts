/**
 * An editing session: a document opened once, with a list of steps.
 *
 * The document is a stack of layers on a canvas, a set of named masks, and (for an animation) its
 * frames. Almost every session is one layer, and then everything is as simple as it looks: the
 * flattened image is the layer itself, with nothing copied.
 *
 * The opened document stays in memory; the current one is it with every step applied. Undo drops
 * steps and replays from the original, or from the snapshot taken at the start of the last call when
 * undoing exactly that call, which is the common case and then costs nothing.
 *
 * Plain TypeScript: no Electron, no worker plumbing. File access comes in through `Io`, so the same
 * engine runs in the worker and in a plain-Node check.
 */

import { type Img, clone, make, resize } from './pixels'
import { type Args, OpError, amount, num, region, text } from './args'
import { type Ctx, type Doc, type Layer, type Op, closest, find, kindOf } from './catalogue'
import { composite, readBlend } from './blend'
import { summary } from './measure'
import './ops/colour'
import './ops/geometry'
import './ops/measures'
import './ops/match'
import './ops/retouch'
import './ops/geometry2'
import './ops/masks'
import './ops/layers'
import './ops/draw'
import './ops/multi'
import './ops/analysis'
import './ops/restore'
import './ops/effects'
import './ops/frames'
import './ops/script'
import './ops/space'

export interface Step {
  op: string
  args: Args
}

export interface Source {
  path: string
  format: string
  /** Bits per channel of the source: 8 or 16. */
  bits: number
  alpha: boolean
  note?: string
  /** The colour profile the source carried, by name, when it had one. */
  profile?: string
  /** Bytes of the source's EXIF block, base64, for export with metadata kept. */
  exif?: string
}

export interface Io {
  load(path: string): Promise<Img>
  readText(path: string): Promise<string>
}

/** One step as a model writes it: {op, ...settings}, {name, ...}, {"curves": {...}} or "invert". */
export function readStep(v: unknown): Step {
  if (typeof v === 'string') return { op: v, args: {} }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new OpError(`a step must be an object like {"op": "exposure", "stops": 0.5}, not ${JSON.stringify(v)}`)
  const o = { ...(v as Args) }
  const name = o.op ?? o.operation ?? o.name ?? o.type
  if (typeof name === 'string' && (o.op != null || o.operation != null || find(name))) {
    delete o.op
    delete o.operation
    if (o.name === name) delete o.name
    if (o.type === name) delete o.type
    // Settings nested under "args" or "settings" are read the same as settings beside "op".
    const nested = o.args ?? o.settings ?? o.params
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      delete o.args
      delete o.settings
      delete o.params
      Object.assign(o, nested)
    }
    return { op: name, args: o }
  }
  const keys = Object.keys(o)
  if (keys.length === 1 && find(keys[0])) {
    const inner = o[keys[0]]
    return { op: keys[0], args: inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Args) : {} }
  }
  throw new OpError(`a step needs "op", the operation's name: ${JSON.stringify(v).slice(0, 120)}`)
}

// ------------------------------------------------------------------ documents

export function newDoc(img: Img, frames?: { imgs: Img[]; delays: number[] }): Doc {
  const base = frames?.imgs[0] ?? img
  return {
    w: base.w,
    h: base.h,
    layers: [{ name: 'background', img: base, x: 0, y: 0, opacity: 1, blend: 'normal', visible: true }],
    active: 0,
    masks: new Map(),
    frames: frames && frames.imgs.length > 1 ? { imgs: frames.imgs, delays: frames.delays, active: 0 } : undefined
  }
}

export function cloneDoc(d: Doc): Doc {
  const frames = d.frames ? { imgs: d.frames.imgs.map(clone), delays: [...d.frames.delays], active: d.frames.active } : undefined
  const layers = d.layers.map((l, i) => ({
    ...l,
    img: frames && i === 0 ? frames.imgs[frames.active] : clone(l.img),
    adjust: l.adjust ? l.adjust.map((s) => ({ op: s.op, args: { ...s.args } })) : undefined
  }))
  return { w: d.w, h: d.h, layers, active: d.active, masks: new Map([...d.masks].map(([k, v]) => [k, new Float32Array(v)])), frames }
}

/** Whether the document is one ordinary layer exactly covering the canvas: then it is its own flattening. */
function plain(d: Doc): boolean {
  if (d.layers.length !== 1) return false
  const l = d.layers[0]
  return l.visible && !l.adjust && !l.mask && l.opacity >= 1 && readBlend(l.blend) === 'normal' && l.x === 0 && l.y === 0 && l.img.w === d.w && l.img.h === d.h
}

/** A layer drawn onto a transparent canvas-sized image (or the layer itself when it already is one). */
export function placed(l: Layer, w: number, h: number): Img {
  if (l.x === 0 && l.y === 0 && l.img.w === w && l.img.h === h) return l.img
  const out = make(w, h)
  for (let y = 0; y < l.img.h; y++) {
    const cy = y + l.y
    if (cy < 0 || cy >= h) continue
    const x0 = Math.max(0, -l.x)
    const x1 = Math.min(l.img.w, w - l.x)
    if (x1 <= x0) continue
    out.d.set(l.img.d.subarray((y * l.img.w + x0) * 4, (y * l.img.w + x1) * 4), (cy * w + x0 + l.x) * 4)
  }
  return out
}

/** The smallest part of an image holding anything visible, and where it sits. */
export function trimmed(img: Img): { img: Img; x: number; y: number } {
  let x0 = img.w
  let y0 = img.h
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      if (img.d[(y * img.w + x) * 4 + 3] > 1 / 1024) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  if (x1 < 0) return { img: make(1, 1), x: 0, y: 0 }
  if (x0 === 0 && y0 === 0 && x1 === img.w - 1 && y1 === img.h - 1) return { img, x: 0, y: 0 }
  const w = x1 - x0 + 1
  const h = y1 - y0 + 1
  const out = make(w, h)
  for (let y = 0; y < h; y++) out.d.set(img.d.subarray(((y + y0) * img.w + x0) * 4, ((y + y0) * img.w + x0 + w) * 4), y * w * 4)
  return { img: out, x: x0, y: y0 }
}

const maskToImg = (m: Float32Array, w: number, h: number): Img => {
  const img = make(w, h)
  for (let i = 0; i < m.length; i++) {
    const p = i * 4
    img.d[p] = img.d[p + 1] = img.d[p + 2] = m[i]
    img.d[p + 3] = 1
  }
  return img
}
const imgToMask = (img: Img): Float32Array => {
  const m = new Float32Array(img.w * img.h)
  for (let i = 0; i < m.length; i++) m[i] = Math.min(1, Math.max(0, img.d[i * 4] * img.d[i * 4 + 3]))
  return m
}

/** Flatten a document. Adjustment layers run their steps through `run`. */
export async function flatten(d: Doc, run: (img: Img, steps: Step[]) => Promise<Img>): Promise<Img> {
  if (d.frames) return d.frames.imgs[d.frames.active]
  if (plain(d)) return d.layers[0].img
  const canvas = make(d.w, d.h)
  for (const l of d.layers) {
    if (!l.visible) continue
    const cov = l.mask ? (d.masks.get(l.mask) ?? null) : null
    if (l.adjust) {
      const adjusted = await run(clone(canvas), l.adjust)
      for (let i = 0, p = 0; i < d.w * d.h; i++, p += 4) {
        const k = l.opacity * (cov ? cov[i] : 1)
        if (k <= 0) continue
        for (let c = 0; c < 3; c++) canvas.d[p + c] += (adjusted.d[p + c] - canvas.d[p + c]) * k
      }
      continue
    }
    composite(canvas, l.img, l.x, l.y, l.opacity, readBlend(l.blend), cov)
  }
  return canvas
}

// ------------------------------------------------------------------ limiting a change

/**
 * Mix a pixel operation's result back over what was there: inside the region, through the mask,
 * feathered, at `mix` strength. Coordinates are the canvas's; the layer sits at (ox, oy).
 */
function blendBack(before: Img, after: Img, a: Args, ox: number, oy: number, cw: number, ch: number, mask: Float32Array | null): void {
  const mix = Math.min(1, Math.max(0, Math.abs(a.mix != null ? amount(a, 'mix', 1) : 1)))
  const canvas = { w: cw, h: ch, d: new Float32Array(0) }
  const r = a.region != null ? region(a.region, canvas, null) : null
  if (a.region != null && (!r || !r.w || !r.h)) throw new OpError(`could not read region ${JSON.stringify(a.region)}`)
  const rect = r ?? { x: 0, y: 0, w: cw, h: ch }
  const fRaw = num(a, 'feather', 0, 0)
  const f = fRaw > 0 && fRaw < 1 ? fRaw * Math.min(rect.w, rect.h) : fRaw
  const inv = a.invert_mask === true || a.invert_mask === 'true'
  for (let y = 0; y < before.h; y++) {
    const cy = y + oy
    const dy = cy < rect.y || cy >= rect.y + rect.h ? -1 : Math.min(cy - rect.y + 0.5, rect.y + rect.h - cy - 0.5)
    for (let x = 0; x < before.w; x++) {
      const cx = x + ox
      const p = (y * before.w + x) * 4
      let k = 0
      if (dy >= 0 && cx >= rect.x && cx < rect.x + rect.w) {
        const d = Math.min(dy, cx - rect.x + 0.5, rect.x + rect.w - cx - 0.5)
        k = f > 0 ? Math.min(1, d / f) : 1
      }
      if (mask) {
        const m = cx >= 0 && cy >= 0 && cx < cw && cy < ch ? mask[cy * cw + cx] : 0
        k *= inv ? 1 - m : m
      }
      k *= mix
      if (k >= 1) continue
      for (let c = 0; c < 4; c++) after.d[p + c] = before.d[p + c] + (after.d[p + c] - before.d[p + c]) * k
    }
  }
}

const limits = (a: Args): boolean => a.region != null || a.mix != null || a.feather != null || a.mask != null

/** Mulberry32: small, fast, and the same every replay. */
export function seeded(seed: number): () => number {
  let t = seed >>> 0 || 0x9e3779b9
  return () => {
    t = (t + 0x6d2b79f5) >>> 0
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

export interface RunResult {
  lines: string[]
  /** Steps recorded by this call. */
  applied: number
  /** The step that failed, when one did; the steps before it stay applied. */
  failed?: string
}

export interface Shown {
  img: Img
  caption: string
}

export class Session {
  private originalDoc: Doc
  doc: Doc
  steps: Step[] = []
  /** The document at the start of the last call, and how many steps it had then. */
  private snapshot: { at: number; doc: Doc; flat: Img } | null = null
  private flat: Img | null = null
  private originalFlat: Img | null = null
  /** What a measurement asked to show instead of the result, this call. */
  shown: Shown | null = null

  constructor(
    readonly name: string,
    public source: Source,
    original: Img,
    private io: Io,
    frames?: { imgs: Img[]; delays: number[] }
  ) {
    this.originalDoc = newDoc(original, frames)
    this.doc = cloneDoc(this.originalDoc)
  }

  /** The flattened current image. */
  get current(): Img {
    if (!this.flat) this.flat = this.flatSync(this.doc)
    return this.flat
  }

  /** The flattened original. */
  get original(): Img {
    if (!this.originalFlat) this.originalFlat = this.flatSync(this.originalDoc)
    return this.originalFlat
  }

  /** The animation's frames, if this is one. */
  get frames(): { imgs: Img[]; delays: number[] } | null {
    return this.doc.frames ? { imgs: this.doc.frames.imgs, delays: this.doc.frames.delays } : null
  }

  /** Flatten without adjustment layers' async parts: refresh() keeps `flat` exact after each change. */
  private flatSync(d: Doc): Img {
    if (d.frames) return d.frames.imgs[d.frames.active]
    if (plain(d)) return d.layers[0].img
    const canvas = make(d.w, d.h)
    for (const l of d.layers) {
      if (!l.visible || l.adjust) continue
      composite(canvas, l.img, l.x, l.y, l.opacity, readBlend(l.blend), l.mask ? (d.masks.get(l.mask) ?? null) : null)
    }
    return canvas
  }

  private async refresh(): Promise<void> {
    this.flat = await flatten(this.doc, (img, steps) => this.runOn(img, steps))
  }

  /** Approximate memory held, in bytes. */
  get bytes(): number {
    const of = (d: Doc): number =>
      (d.frames ? d.frames.imgs.reduce((n, f) => n + f.d.length, 0) : d.layers.reduce((n, l) => n + l.img.d.length, 0)) +
      [...d.masks.values()].reduce((n, m) => n + m.length / 4, 0)
    return (of(this.originalDoc) + of(this.doc) + (this.snapshot ? of(this.snapshot.doc) : 0)) * 4
  }

  describe(): string {
    const s = this.source
    const d = this.doc
    const parts = [`From ${s.path} (${s.format}, ${s.bits}-bit${s.alpha ? ', with transparency' : ''}${s.profile ? `, ${s.profile} profile` : ''}${s.note ? `, ${s.note}` : ''})`]
    if (d.frames) parts.push(`${d.frames.imgs.length} frames, showing frame ${d.frames.active + 1}`)
    if (d.layers.length > 1) parts.push(`layers (bottom first): ${d.layers.map((l, i) => `${i === d.active ? '*' : ''}${l.name}${l.adjust ? ' (adjustment)' : ''}${l.visible ? '' : ' (hidden)'}`).join(', ')}`)
    if (d.masks.size) parts.push(`masks: ${[...d.masks.keys()].join(', ')}`)
    parts.push(`${this.steps.length} step${this.steps.length === 1 ? '' : 's'} so far${this.steps.length ? `: ${this.steps.map((x) => x.op).join(', ')}` : ''}`)
    return parts.join('; ') + '.'
  }

  /** Run steps on a separate image (an adjustment layer's, a variant's, a recipe's). */
  async runOn(img: Img, steps: unknown[]): Promise<Img> {
    const sub = new Session(this.name, this.source, img, this.io)
    sub.originalDoc = sub.doc
    for (let i = 0; i < steps.length; i++) {
      const s = readStep(steps[i])
      const done = await sub.step(s, [], true)
      if (done) sub.steps.push(done)
      await sub.refresh()
    }
    return sub.current
  }

  private ctx(lines: string[], record: (a: Args) => void): Ctx {
    const self = this
    return {
      load: (p) => this.io.load(p),
      readText: (p) => this.io.readText(p),
      original: () => this.original,
      before: () => this.snapshot?.flat ?? this.current,
      describe: () => this.describe(),
      note: (l) => lines.push(l),
      record,
      get doc() {
        return self.doc
      },
      composite: () => this.current,
      mask: (name) => {
        const m = this.doc.masks.get(String(name))
        if (!m) throw new OpError(`no mask "${name}"${this.doc.masks.size ? `; there are: ${[...this.doc.masks.keys()].join(', ')}` : '; make one with a mask operation first (select_shape, select_colour, magic_wand, ...)'}`)
        return m
      },
      setMask: (name, plane) => {
        if (plane) this.doc.masks.set(String(name), plane)
        else this.doc.masks.delete(String(name))
      },
      show: (img, caption) => {
        this.shown = { img, caption }
      },
      imageAtStep: async (n) => {
        const sub = new Session(this.name, this.source, this.original, this.io)
        sub.originalDoc = cloneDoc(this.originalDoc)
        sub.doc = cloneDoc(this.originalDoc)
        await sub.replay(this.steps.slice(0, Math.max(0, Math.min(this.steps.length, n))))
        return sub.current
      },
      runSteps: (img, steps) => this.runOn(img, steps),
      random: (seed) => seeded(seed ?? 0x5eed + this.steps.length * 7919)
    }
  }

  private activeLayer(): Layer {
    const l = this.doc.layers[this.doc.active]
    if (!l) throw new OpError('no active layer')
    return l
  }

  /** Run one step on the document. Returns the step as recorded, or null for a measurement. */
  private async step(s: Step, lines: string[], quiet = false): Promise<Step | null> {
    const op = find(s.op)
    if (!op) {
      const near = closest(s.op)
      throw new OpError(`no operation "${s.op}"${near.length ? `; did you mean ${near.join(', ')}?` : ''}`)
    }
    let stored: Args = s.args
    const sink = quiet ? [] : lines
    const ctx = this.ctx(sink, (a) => {
      stored = a
    })
    const silent = this.ctx([], () => undefined)
    const kind = kindOf(op)
    const d = this.doc

    if (kind === 'measure') {
      await op.run(this.current, s.args, ctx)
      return null
    }

    if (kind === 'pixel') {
      const layer = this.activeLayer()
      if (layer.adjust) throw new OpError(`"${layer.name}" is an adjustment layer; select a pixel layer with select_layer, or change its steps with adjustment_layer`)
      // Drawing anywhere on the canvas needs a layer that covers it.
      if (op.group === 'draw' && !d.frames && (layer.x !== 0 || layer.y !== 0 || layer.img.w !== d.w || layer.img.h !== d.h)) {
        layer.img = placed(layer, d.w, d.h)
        layer.x = 0
        layer.y = 0
      }
      const mask = s.args.mask != null ? ctx.mask(text(s.args, 'mask')) : null
      const targets = d.frames ? d.frames.imgs.map((_, i) => i) : [-1]
      for (const t of targets) {
        const img = t < 0 ? layer.img : d.frames!.imgs[t]
        const ow = img.w
        const oh = img.h
        const before = limits(s.args) ? clone(img) : null
        const out = (await op.run(img, s.args, t <= 0 ? ctx : silent)) ?? img
        if (out.w !== ow || out.h !== oh) {
          // A pixel operation that grows the picture (a shadow, a border) changes the canvas.
          if (d.layers.length > 1 || d.frames) throw new OpError(`${op.name} changed the size, which needs a single-layer still image`)
          layer.img = out
          d.w = out.w
          d.h = out.h
          if (d.masks.size) {
            d.masks = new Map([...d.masks].map(([k, m]) => [k, imgToMask(resize(maskToImg(m, ow, oh), out.w, out.h))]))
          }
        } else {
          if (t < 0) layer.img = out
          else d.frames!.imgs[t] = out
          if (before) blendBack(before, out, s.args, t < 0 ? layer.x : 0, t < 0 ? layer.y : 0, d.w, d.h, mask)
        }
      }
      if (d.frames) d.layers[0].img = d.frames.imgs[d.frames.active]
      this.flat = null
      return { op: op.name, args: stored }
    }

    if (kind === 'canvas') {
      const planned = op.plan ? await op.plan(this.current, s.args, ctx) : s.args
      if (planned !== s.args) stored = planned
      const transform = async (img: Img, first: boolean): Promise<Img> => (await op.run(img, planned, first ? ctx : silent)) ?? img
      if (d.frames) {
        for (let i = 0; i < d.frames.imgs.length; i++) d.frames.imgs[i] = await transform(d.frames.imgs[i], i === 0)
        d.w = d.frames.imgs[0].w
        d.h = d.frames.imgs[0].h
        d.layers[0].img = d.frames.imgs[d.frames.active]
      } else {
        let first = true
        for (const l of d.layers) {
          if (l.adjust) continue
          const onCanvas = placed(l, d.w, d.h)
          l.img = await transform(l.x || l.y || l.img.w !== d.w || l.img.h !== d.h ? onCanvas : l.img, first)
          l.x = 0
          l.y = 0
          first = false
        }
        for (const [k, m] of [...d.masks]) d.masks.set(k, imgToMask(await transform(maskToImg(m, d.w, d.h), false)))
        const any = d.layers.find((l) => !l.adjust)
        if (any) {
          d.w = any.img.w
          d.h = any.img.h
        }
      }
      this.flat = null
      return { op: op.name, args: stored }
    }

    // mask, layers, multi, frames: the operation works through the document (ctx.doc, ctx.setMask).
    const result = await op.run(this.current, s.args, ctx)
    if (kind === 'multi' && result) this.doc = newDoc(result)
    if (kind === 'frames' && d.frames) d.layers[0].img = d.frames.imgs[d.frames.active]
    this.flat = null
    return { op: op.name, args: stored }
  }

  /** Apply a call's steps in order, stopping at the first that fails. */
  async apply(list: unknown[]): Promise<RunResult> {
    const lines: string[] = []
    this.shown = null
    // A clone: `current` may be the live layer image, which an in-place step would then mutate,
    // corrupting both the before/after and the fast undo.
    this.snapshot = { at: this.steps.length, doc: cloneDoc(this.doc), flat: clone(this.current) }
    let applied = 0
    try {
      for (let i = 0; i < list.length; i++) {
        try {
          const s = readStep(list[i])
          const done = await this.step(s, lines)
          await this.refresh()
          if (done) {
            this.steps.push(done)
            applied++
          }
        } catch (err) {
          await this.refresh().catch(() => undefined)
          const name = (list[i] as Args)?.op ?? list[i]
          const msg = err instanceof Error ? err.message : String(err)
          return { lines, applied, failed: `Step ${i + 1} (${typeof name === 'string' ? name : '?'}) failed: ${msg}.${i ? ` Steps 1-${i} were applied.` : ''}` }
        }
      }
      return { lines, applied }
    } finally {
      if (!applied) this.snapshot = null
    }
  }

  /** Drop the last n steps ('all' for every one) and rebuild the document. */
  async undo(n: number | 'all'): Promise<string> {
    const keep = n === 'all' ? 0 : Math.max(0, this.steps.length - Math.max(1, Math.floor(n)))
    const dropped = this.steps.length - keep
    if (!dropped) return 'Nothing to undo.'
    const snap = this.snapshot
    if (snap && snap.at === keep) {
      this.doc = snap.doc
      this.flat = snap.flat
      this.steps = this.steps.slice(0, keep)
    } else {
      await this.replay(this.steps.slice(0, keep))
    }
    this.snapshot = null
    return `Undid ${dropped} step${dropped === 1 ? '' : 's'}; ${keep} remain.`
  }

  /** Rebuild from the original with these steps (after a restart, or a deep undo). */
  async replay(steps: Step[]): Promise<void> {
    this.doc = cloneDoc(this.originalDoc)
    this.flat = null
    this.steps = []
    for (const s of steps) {
      const done = await this.step(s, [], true)
      await this.refresh()
      if (done) this.steps.push(done)
    }
    this.snapshot = null
  }

  /** Make the current document the new starting point: after an export replaced the source file. */
  commit(source: Source): void {
    this.originalDoc = cloneDoc(this.doc)
    this.originalFlat = null
    this.source = source
    this.steps = []
    this.snapshot = null
  }

  /** The flattened image as the last call began (for a before/after), or the current one. */
  snapshotImage(): Img {
    return this.snapshot?.flat ?? this.current
  }

  summary(): string {
    return summary(this.current)
  }
}
