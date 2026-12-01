/**
 * The catalogue: every operation the image tool knows, by name.
 *
 * The model is given the names, grouped, with a line each; it looks an operation's settings up with
 * `help` the first time it needs them. That keeps the tool's description short however big the
 * catalogue grows, which matters on a local model whose context is the scarce thing.
 *
 * An operation either changes the image (`run` returns the new image, or changes it in place) or
 * only reads it (`measure`), in which case it is not recorded as a step and undo skips over it.
 */

import type { Img } from './pixels'
import type { Args } from './args'

export type Group = 'colour' | 'retouch' | 'geometry' | 'mask' | 'layers' | 'draw' | 'multi' | 'frames' | 'advanced' | 'measure'

export const GROUP_TITLES: Record<Group, string> = {
  colour: 'Colour and tone',
  retouch: 'Retouch and effects',
  geometry: 'Geometry',
  mask: 'Masks and transparency (named masks; any colour or retouch step takes mask: "name")',
  layers: 'Layers',
  draw: 'Text and drawing',
  multi: 'Several images',
  frames: 'Animation frames (GIF, APNG, animated WebP)',
  advanced: 'Advanced',
  measure: 'Measurements (read the image, change nothing)'
}

/**
 * How the engine runs an operation.
 * - pixel: changes the active layer's pixels in place, same size; region, mask, feather and mix apply.
 * - canvas: changes the canvas (size, shape, orientation); applied to every layer, mask and frame alike.
 * - mask: creates or changes named masks; pixels untouched.
 * - layers: changes the layer stack through ctx.doc.
 * - multi: makes a new image from this one and others; the result replaces the document.
 * - frames: changes an animation's frames through ctx.doc.
 * - measure: reads, changes nothing, not recorded as a step.
 */
export type Kind = 'pixel' | 'canvas' | 'mask' | 'layers' | 'multi' | 'frames' | 'measure'

const KIND_OF_GROUP: Record<Group, Kind> = {
  colour: 'pixel',
  retouch: 'pixel',
  draw: 'pixel',
  geometry: 'canvas',
  mask: 'mask',
  layers: 'layers',
  multi: 'multi',
  frames: 'frames',
  advanced: 'pixel',
  measure: 'measure'
}

export function kindOf(op: Op): Kind {
  if (op.measure) return 'measure'
  return op.kind ?? KIND_OF_GROUP[op.group]
}

/** A layer in the document. Bottom first; the first is the background. */
export interface Layer {
  name: string
  /** Its pixels, its own size, placed at (x, y) on the canvas. */
  img: Img
  x: number
  y: number
  opacity: number
  blend: string
  visible: boolean
  /** A named mask (canvas coordinates) limiting where the layer shows. */
  mask?: string
  /** An adjustment layer applies these steps to everything below it instead of having pixels. */
  adjust?: { op: string; args: Args }[]
}

export interface Doc {
  w: number
  h: number
  layers: Layer[]
  /** Index of the layer pixel operations work on. */
  active: number
  /** Named masks, canvas-sized planes, 0 to 1. */
  masks: Map<string, Float32Array>
  /** An animation: every frame is a full canvas; `layers[0].img` is the active frame. */
  frames?: { imgs: Img[]; delays: number[]; active: number }
}

/** What an operation can reach besides the image itself. */
export interface Ctx {
  /** Another image from disk, at full resolution: a reference to match, or something to compare against. */
  load(path: string): Promise<Img>
  /** A text file (a .cube LUT). */
  readText(path: string): Promise<string>
  /** The image as it was opened, before any step (flattened). */
  original(): Img
  /** The image as it was when this call began (flattened). */
  before(): Img
  /** Where the image came from, in a line: file, format, bit depth, steps so far. */
  describe(): string
  /** Lines for the reply: what was measured, or what an operation decided on its own. */
  note(line: string): void
  /**
   * Replace the arguments this step is stored with. For operations that work something out from
   * outside the session (a reference image, a LUT file), so a replay after a restart does not
   * depend on that file still being there.
   */
  record(args: Args): void
  /** The live document: layers, masks, frames. */
  doc: Doc
  /** Everything visible, flattened. */
  composite(): Img
  /** A named mask (canvas-sized), or an error naming the masks there are. */
  mask(name: string): Float32Array
  /** Create, replace or (with null) delete a named mask. */
  setMask(name: string, plane: Float32Array | null): void
  /** Show this image as the call's preview instead of the result (a map, an overlay, a grid of options). */
  show(img: Img, caption: string): void
  /** The flattened image after the first n steps, by replaying them. */
  imageAtStep(n: number): Promise<Img>
  /** Run steps on any image (adjustment layers, variants, recipes); returns the result. */
  runSteps(img: Img, steps: unknown[]): Promise<Img>
  /** A deterministic random source, so a step replays the same. */
  random(seed?: number): () => number
}

export interface Op {
  name: string
  group: Group
  /** How the engine runs it; by default from the group. */
  kind?: Kind
  /** One line for the list. */
  summary: string
  /** Its settings, for `help`: one per line, `name: what it means (default)`. */
  params: string[]
  /** An example step, for `help`. */
  example?: Args
  /** Reads the image and changes nothing. */
  measure?: boolean
  /**
   * For canvas operations whose result depends on the picture (auto-trim, straighten): turn the
   * arguments into explicit ones from the flattened image, so every layer and mask gets the same.
   */
  plan?(composite: Img, a: Args, ctx: Ctx): Args | Promise<Args>
  run(img: Img, a: Args, ctx: Ctx): Img | void | Promise<Img | void>
}

const ops = new Map<string, Op>()
const aliases = new Map<string, string>()

export function register(list: Op[]): void {
  for (const op of list) ops.set(op.name, op)
}

export function alias(name: string, to: string): void {
  aliases.set(name, to)
}

const norm = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/colou?r/g, 'colour')
    .replace(/greys?|grays?/g, (m) => m.replace('a', 'e'))

export function find(name: string): Op | undefined {
  const n = norm(name)
  return ops.get(n) ?? ops.get(aliases.get(n) ?? '')
}

/** Names close to a mistyped one, for the error. */
export function closest(name: string, k = 3): string[] {
  const n = norm(name)
  const dist = (a: string, b: string): number => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)])
    for (let j = 1; j <= b.length; j++) d[0][j] = j
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    return d[a.length][b.length]
  }
  const all = [...ops.keys(), ...aliases.keys()]
  return [...new Set(all.filter((o) => o.includes(n) || n.includes(o)).concat(all.sort((a, b) => dist(n, a) - dist(n, b)).slice(0, k)))]
    .map((o) => aliases.get(o) ?? o)
    .filter((o, i, list) => list.indexOf(o) === i)
    .slice(0, k)
}

export function allOps(): Op[] {
  return [...ops.values()]
}

/** The list the model reads: names by group, a line each. */
export function listing(): string {
  const out: string[] = []
  for (const g of Object.keys(GROUP_TITLES) as Group[]) {
    const mine = allOps().filter((o) => o.group === g)
    if (!mine.length) continue
    out.push(`${GROUP_TITLES[g]}:`)
    for (const o of mine) out.push(`  ${o.name}: ${o.summary}`)
  }
  return out.join('\n')
}

/** Short names only, for the tool description. */
export function names(): string {
  return (Object.keys(GROUP_TITLES) as Group[])
    .map((g) => `${GROUP_TITLES[g].replace(/ \(.*\)$/, '')}: ${allOps().filter((o) => o.group === g).map((o) => o.name).join(', ')}`)
    .join('\n')
}

export function help(name: string): string {
  const op = find(name)
  if (!op) {
    const near = closest(name)
    return `No operation "${name}".${near.length ? ` Did you mean ${near.join(', ')}?` : ''}`
  }
  const lines = [`${op.name}: ${op.summary}`]
  if (op.params.length) lines.push(...op.params.map((p) => `  ${p}`))
  else lines.push('  (no settings)')
  if (op.example) lines.push(`  Example step: ${JSON.stringify({ op: op.name, ...op.example })}`)
  return lines.join('\n')
}

/** Settings every operation that changes colour also takes. */
export const COMMON_PARAMS = [
  'region: limit the change to an area: [x, y, w, h], a name ("top-left", "centre", "bottom-half"), a grid cell ("C4") or cells ("B2:D5") (whole image)',
  'mask: limit the change to a named mask (make one with a mask operation); invert_mask: true for outside it',
  'feather: soften the region edge, in pixels or as a fraction of the region (0)',
  'mix: how much of the result to keep, 0 to 1 or 0 to 100 (1)'
]
