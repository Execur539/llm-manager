/**
 * Masks and transparency. A mask is a named canvas-sized plane, 0 to 1, that any colour or retouch
 * step can be limited to with mask: "name". Selections build masks; chroma key, background removal
 * and the alpha tools change the active layer's transparency directly.
 */

import { type Img, blurPlane, luma, parseColor, rgbToLab } from '../pixels'
import { type Args, OpError, amount, num, point, region, text } from '../args'
import { type Ctx, type Op, register, alias } from '../catalogue'
import { clamp01 } from './common'

const DEFAULT = 'selection'

/** Combine a new plane with whatever mask is already stored under the name. */
function combine(ctx: Ctx, name: string, next: Float32Array, how: string): void {
  const prev = ctx.doc.masks.get(name)
  if (!prev || how === 'replace') {
    ctx.setMask(name, next)
    return
  }
  for (let i = 0; i < next.length; i++) {
    if (how === 'add' || how === 'union') next[i] = Math.max(prev[i], next[i])
    else if (how === 'subtract') next[i] = Math.max(0, prev[i] - next[i])
    else if (how === 'intersect') next[i] = Math.min(prev[i], next[i])
    else if (how === 'difference') next[i] = Math.abs(prev[i] - next[i])
  }
  ctx.setMask(name, next)
}

function feather(plane: Float32Array, w: number, h: number, px: number): void {
  if (px <= 0) return
  const b = blurPlane(plane, w, h, px / 2.5)
  plane.set(b)
}

const maskParams = ['name: the mask to make or change (selection)', 'combine: "replace", "add", "subtract" or "intersect" with an existing mask of that name (replace)', 'feather: soft edge in pixels (0)']

const selectShape: Op = {
  name: 'select_shape',
  group: 'mask',
  summary: 'select a rectangle, ellipse or polygon into a mask',
  params: [
    'shape: "rectangle", "ellipse" or "polygon" (rectangle)',
    'region: for rectangle/ellipse, the area: [x, y, w, h], a name or grid cells',
    'points: for polygon, [[x, y], ...]',
    ...maskParams
  ],
  example: { shape: 'ellipse', region: 'C3:F6', name: 'face' },
  run(img, a, ctx) {
    const shape = text(a, 'shape', a.points ? 'polygon' : 'rectangle').toLowerCase()
    const m = new Float32Array(img.w * img.h)
    if (shape.startsWith('poly')) {
      const pts = (a.points as unknown[] | undefined)?.map((p) => point(p, img)).filter(Boolean) as [number, number][] | undefined
      if (!pts || pts.length < 3) throw new OpError('polygon needs points: at least three [x, y]')
      fillPolygon(m, img.w, img.h, pts)
    } else {
      const r = region(a.region, img, null)
      if (!r || !r.w) throw new OpError(`${shape} needs region`)
      if (shape.startsWith('ell') || shape.startsWith('circ')) {
        const cx = r.x + r.w / 2
        const cy = r.y + r.h / 2
        const rx = r.w / 2
        const ry = r.h / 2
        for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) { const dx = (x + 0.5 - cx) / rx; const dy = (y + 0.5 - cy) / ry; if (dx * dx + dy * dy <= 1) m[y * img.w + x] = 1 }
      } else {
        for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) m[y * img.w + x] = 1
      }
    }
    feather(m, img.w, img.h, num(a, 'feather', 0, 0))
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    ctx.note(`select_shape: mask "${text(a, 'name', DEFAULT)}" set.`)
  }
}

function fillPolygon(m: Float32Array, w: number, h: number, pts: [number, number][]): void {
  let minY = h
  let maxY = 0
  for (const [, y] of pts) { minY = Math.min(minY, y); maxY = Math.max(maxY, y) }
  for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(h - 1, Math.ceil(maxY)); y++) {
    const xs: number[] = []
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i]
      const [x2, y2] = pts[(i + 1) % pts.length]
      if (y1 <= y + 0.5 && y2 > y + 0.5 || y2 <= y + 0.5 && y1 > y + 0.5) xs.push(x1 + ((y + 0.5 - y1) / (y2 - y1)) * (x2 - x1))
    }
    xs.sort((p, q) => p - q)
    for (let i = 0; i + 1 < xs.length; i += 2) for (let x = Math.max(0, Math.ceil(xs[i])); x < Math.min(w, Math.ceil(xs[i + 1])); x++) m[y * w + x] = 1
  }
}

const selectColour: Op = {
  name: 'select_colour',
  group: 'mask',
  summary: 'select everywhere a colour appears (by similarity), across the whole image',
  params: [
    'colour: the colour to select, e.g. "#88c0ff" (or sample it with at)',
    'at: a point to sample the target colour from instead',
    'tolerance: 0 to 100 (15)',
    ...maskParams
  ],
  example: { colour: '#3a7bd5', tolerance: 20, name: 'sky' },
  run(img, a, ctx) {
    const target = sampleTarget(img, a)
    const tol = num(a, 'tolerance', 15, 0, 100) * 1.2
    const m = new Float32Array(img.w * img.h)
    const lab = [0, 0, 0]
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
      rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
      const d = Math.hypot(lab[0] - target[0], lab[1] - target[1], lab[2] - target[2])
      m[i] = clamp01(1 - d / Math.max(1, tol))
    }
    feather(m, img.w, img.h, num(a, 'feather', 0, 0))
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    ctx.note(`select_colour: mask "${text(a, 'name', DEFAULT)}" set.`)
  }
}

function sampleTarget(img: Img, a: Args): number[] {
  const lab = [0, 0, 0]
  if (a.colour != null || a.color != null) {
    const c = parseColor(a.colour ?? a.color)
    rgbToLab(c[0], c[1], c[2], lab)
    return [...lab]
  }
  const pt = point(a.at ?? a.point, img)
  if (!pt) throw new OpError('select_colour needs colour or at (a point to sample)')
  const p = (Math.min(img.h - 1, pt[1]) * img.w + Math.min(img.w - 1, pt[0])) * 4
  rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
  return [...lab]
}

const magicWand: Op = {
  name: 'magic_wand',
  group: 'mask',
  summary: 'select a connected area of similar colour, spreading out from a point',
  params: ['at: the point to start from (required)', 'tolerance: 0 to 100 (15)', ...maskParams],
  example: { at: [200, 150], tolerance: 18, name: 'wall' },
  run(img, a, ctx) {
    const pt = point(a.at ?? a.point, img)
    if (!pt) throw new OpError('magic_wand needs at: a point')
    const tol = num(a, 'tolerance', 15, 0, 100) * 1.2
    const w = img.w
    const h = img.h
    const seed = (Math.min(h - 1, pt[1]) * w + Math.min(w - 1, pt[0]))
    const lab0 = [0, 0, 0]
    rgbToLab(img.d[seed * 4], img.d[seed * 4 + 1], img.d[seed * 4 + 2], lab0)
    const m = new Float32Array(w * h)
    const stack = [seed]
    const seen = new Uint8Array(w * h)
    seen[seed] = 1
    const lab = [0, 0, 0]
    while (stack.length) {
      const i = stack.pop()!
      rgbToLab(img.d[i * 4], img.d[i * 4 + 1], img.d[i * 4 + 2], lab)
      const d = Math.hypot(lab[0] - lab0[0], lab[1] - lab0[1], lab[2] - lab0[2])
      if (d > tol) continue
      m[i] = 1
      const x = i % w
      const y = (i / w) | 0
      if (x > 0 && !seen[i - 1]) { seen[i - 1] = 1; stack.push(i - 1) }
      if (x < w - 1 && !seen[i + 1]) { seen[i + 1] = 1; stack.push(i + 1) }
      if (y > 0 && !seen[i - w]) { seen[i - w] = 1; stack.push(i - w) }
      if (y < h - 1 && !seen[i + w]) { seen[i + w] = 1; stack.push(i + w) }
    }
    feather(m, w, h, num(a, 'feather', 0, 0))
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    let count = 0
    for (const v of m) if (v > 0.5) count++
    ctx.note(`magic_wand: selected ${((count / m.length) * 100).toFixed(1)}% into mask "${text(a, 'name', DEFAULT)}".`)
  }
}

const gradientMask: Op = {
  name: 'gradient_mask',
  group: 'mask',
  summary: 'a smooth gradient selection, linear or radial (for graduated adjustments)',
  params: [
    'type: "linear" or "radial" (linear)',
    'from: start point (full strength); to: end point (zero). For linear, the direction; for radial, centre and edge',
    'reverse: swap the ends (false)',
    ...maskParams
  ],
  example: { type: 'linear', from: [0, 0], to: [0, 400], name: 'sky-grad' },
  run(img, a, ctx) {
    const type = text(a, 'type', 'linear').toLowerCase()
    const from = point(a.from, img) ?? [0, 0]
    const to = point(a.to, img) ?? [0, img.h]
    const rev = a.reverse === true || a.reverse === 'true'
    const m = new Float32Array(img.w * img.h)
    if (type.startsWith('rad')) {
      const maxR = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
      for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const t = clamp01(Math.hypot(x - from[0], y - from[1]) / maxR); m[y * img.w + x] = rev ? t : 1 - t }
    } else {
      const dx = to[0] - from[0]
      const dy = to[1] - from[1]
      const len2 = dx * dx + dy * dy || 1
      for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const t = clamp01(((x - from[0]) * dx + (y - from[1]) * dy) / len2); m[y * img.w + x] = rev ? t : 1 - t }
    }
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    ctx.note(`gradient_mask: mask "${text(a, 'name', DEFAULT)}" set.`)
  }
}

const luminosityMask: Op = {
  name: 'luminosity_mask',
  group: 'mask',
  summary: 'select by brightness (highlights, shadows or midtones)',
  params: ['range: "highlights", "shadows" or "midtones" (highlights)', 'strength: how tight the range is, 0 to 100 (50)', ...maskParams],
  example: { range: 'shadows', name: 'darks' },
  run(img, a, ctx) {
    const range = text(a, 'range', 'highlights').toLowerCase()
    const tight = 1 + (num(a, 'strength', 50, 0, 100) / 100) * 2
    const m = new Float32Array(img.w * img.h)
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
      const L = clamp01(luma(img.d[p], img.d[p + 1], img.d[p + 2]))
      let v = L
      if (range.startsWith('shad')) v = 1 - L
      else if (range.startsWith('mid')) v = 1 - Math.abs(L - 0.5) * 2
      m[i] = Math.pow(clamp01(v), tight)
    }
    feather(m, img.w, img.h, num(a, 'feather', 0, 0))
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    ctx.note(`luminosity_mask: mask "${text(a, 'name', DEFAULT)}" set.`)
  }
}

const refineMask: Op = {
  name: 'refine_mask',
  group: 'mask',
  summary: 'feather, expand, contract, smooth or invert an existing mask',
  params: [
    'name: the mask to refine (selection)',
    'feather: soften the edge, in pixels',
    'expand: grow the selection, in pixels (negative to contract)',
    'smooth: round off jagged edges, in pixels',
    'invert: swap selected and not (false)'
  ],
  example: { name: 'face', feather: 3, expand: 2 },
  run(img, a, ctx) {
    const name = text(a, 'name', DEFAULT)
    const m = Float32Array.from(ctx.mask(name))
    const w = img.w
    const h = img.h
    const expand = Math.round(num(a, 'expand', 0))
    if (expand) {
      const grow = expand > 0
      const r = Math.abs(expand)
      const b = blurPlane(m, w, h, r / 2)
      for (let i = 0; i < m.length; i++) m[i] = b[i] > (grow ? 0.15 : 0.85) ? (grow ? Math.max(m[i], b[i] > 0.15 ? 1 : 0) : m[i]) : grow ? m[i] : 0
      // Simpler, robust morphology via threshold of the blurred mask.
      for (let i = 0; i < m.length; i++) m[i] = clamp01(grow ? (b[i] > 0.2 ? 1 : m[i]) : b[i] < 0.8 ? 0 : m[i])
    }
    const smooth = num(a, 'smooth', 0, 0)
    if (smooth) { const b = blurPlane(m, w, h, smooth / 2.5); for (let i = 0; i < m.length; i++) m[i] = b[i] > 0.5 ? 1 : 0 }
    const feath = num(a, 'feather', 0, 0)
    if (feath) feather(m, w, h, feath)
    if (a.invert === true || a.invert === 'true') for (let i = 0; i < m.length; i++) m[i] = 1 - m[i]
    ctx.setMask(name, m)
    ctx.note(`refine_mask: "${name}" updated.`)
  }
}

const maskFrom: Op = {
  name: 'mask_from_alpha',
  group: 'mask',
  summary: 'make a mask from the image\'s own transparency',
  params: [...maskParams],
  example: { name: 'shape' },
  run(img, a, ctx) {
    const m = new Float32Array(img.w * img.h)
    for (let i = 0; i < m.length; i++) m[i] = clamp01(img.d[i * 4 + 3])
    combine(ctx, text(a, 'name', DEFAULT), m, text(a, 'combine', 'replace'))
    ctx.note(`mask_from_alpha: mask "${text(a, 'name', DEFAULT)}" set.`)
  }
}

// ------------------------------------------------------------------ transparency (pixel, change alpha)

const chromaKey: Op = {
  name: 'chroma_key',
  group: 'mask',
  kind: 'pixel',
  summary: 'remove a solid colour background (green/blue screen), making it transparent',
  params: [
    'colour: the key colour ("#00ff00" green; "#0000ff" for blue)',
    'at: sample the key colour from a point instead',
    'tolerance: 0 to 100 (30)',
    'spill: 0 to 100, remove the key colour spilling onto edges (50)'
  ],
  example: { colour: 'green', tolerance: 35 },
  run(img, a, ctx) {
    const target = sampleTarget(img, a.colour == null && a.color == null && a.at == null ? { colour: 'green' } : a)
    const tol = num(a, 'tolerance', 30, 0, 100) * 1.3
    const spill = num(a, 'spill', 50, 0, 100) / 100
    const lab = [0, 0, 0]
    let keyed = 0
    for (let p = 0; p < img.d.length; p += 4) {
      rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
      const d = Math.hypot(lab[0] - target[0], lab[1] - target[1], lab[2] - target[2])
      const a0 = clamp01((d - tol * 0.5) / Math.max(1, tol))
      if (a0 < 1) keyed++
      img.d[p + 3] *= a0
      // Spill: pull edge colours away from the key hue.
      if (spill > 0 && a0 > 0 && a0 < 1) {
        const L = luma(img.d[p], img.d[p + 1], img.d[p + 2])
        for (let c = 0; c < 3; c++) img.d[p + c] += (L - img.d[p + c]) * spill * (1 - a0)
      }
    }
    ctx.note(`chroma_key: made ${((keyed / (img.w * img.h)) * 100).toFixed(0)}% of pixels fully or partly transparent.`)
  }
}

const removeBackground: Op = {
  name: 'remove_background',
  group: 'mask',
  kind: 'pixel',
  summary: 'remove a plain background that touches the edges, making it transparent',
  params: ['tolerance: 0 to 100 (12)', 'feather: soft edge in pixels (1)'],
  example: { tolerance: 14 },
  run(img, a, ctx) {
    const w = img.w
    const h = img.h
    const tol = num(a, 'tolerance', 12, 0, 100) * 1.2
    // Flood from the border through pixels like the border colour.
    const lab = [0, 0, 0]
    const bg = [0, 0, 0]
    let n = 0
    const edge = (p: number): void => { rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab); bg[0] += lab[0]; bg[1] += lab[1]; bg[2] += lab[2]; n++ }
    for (let x = 0; x < w; x++) { edge((x) * 4); edge(((h - 1) * w + x) * 4) }
    for (let y = 0; y < h; y++) { edge((y * w) * 4); edge((y * w + w - 1) * 4) }
    for (let c = 0; c < 3; c++) bg[c] /= n
    const mask = new Uint8Array(w * h)
    const stack: number[] = []
    for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x) }
    for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1) }
    while (stack.length) {
      const i = stack.pop()!
      if (mask[i]) continue
      rgbToLab(img.d[i * 4], img.d[i * 4 + 1], img.d[i * 4 + 2], lab)
      if (Math.hypot(lab[0] - bg[0], lab[1] - bg[1], lab[2] - bg[2]) > tol) continue
      mask[i] = 1
      const x = i % w
      const y = (i / w) | 0
      if (x > 0) stack.push(i - 1)
      if (x < w - 1) stack.push(i + 1)
      if (y > 0) stack.push(i - w)
      if (y < h - 1) stack.push(i + w)
    }
    const plane = new Float32Array(w * h)
    for (let i = 0; i < plane.length; i++) plane[i] = mask[i] ? 0 : 1
    const feath = num(a, 'feather', 1, 0)
    if (feath) feather(plane, w, h, feath)
    let removed = 0
    for (let i = 0; i < plane.length; i++) { img.d[i * 4 + 3] *= plane[i]; if (plane[i] < 1) removed++ }
    ctx.note(`remove_background: cleared ${((removed / (w * h)) * 100).toFixed(0)}% from the edges inward.`)
  }
}

const alphaOp: Op = {
  name: 'alpha',
  group: 'mask',
  kind: 'pixel',
  summary: 'transparency tools: set from a mask, from brightness, fill opaque, or feather',
  params: [
    'mode: "from_mask" (name a mask), "from_luminance" (dark = transparent), "fill" (make fully opaque), "feather" (soften the alpha edge), "threshold" (hard cut)',
    'name: the mask, for from_mask',
    'radius: for feather, in pixels (2)',
    'level: for threshold, 0 to 255 (128)'
  ],
  example: { mode: 'from_mask', name: 'subject' },
  run(img, a, ctx) {
    const mode = text(a, 'mode', 'fill').toLowerCase()
    if (mode === 'from_mask') {
      const m = ctx.mask(text(a, 'name', DEFAULT))
      for (let i = 0; i < m.length; i++) img.d[i * 4 + 3] = m[i]
    } else if (mode === 'from_luminance' || mode === 'from_luma') {
      for (let p = 0; p < img.d.length; p += 4) img.d[p + 3] = clamp01(luma(img.d[p], img.d[p + 1], img.d[p + 2]))
    } else if (mode === 'feather') {
      const plane = new Float32Array(img.w * img.h)
      for (let i = 0; i < plane.length; i++) plane[i] = img.d[i * 4 + 3]
      const b = blurPlane(plane, img.w, img.h, num(a, 'radius', 2, 0.3, 200) / 2)
      for (let i = 0; i < plane.length; i++) img.d[i * 4 + 3] = b[i]
    } else if (mode === 'threshold') {
      const t = num(a, 'level', 128, 0, 255) / 255
      for (let p = 0; p < img.d.length; p += 4) img.d[p + 3] = img.d[p + 3] >= t ? 1 : 0
    } else {
      for (let p = 0; p < img.d.length; p += 4) img.d[p + 3] = 1
    }
  }
}

register([selectShape, selectColour, magicWand, gradientMask, luminosityMask, refineMask, maskFrom, chromaKey, removeBackground, alphaOp])
alias('select', 'select_shape')
alias('select_rectangle', 'select_shape')
alias('select_ellipse', 'select_shape')
alias('colour_range', 'select_colour')
alias('color_range', 'select_colour')
alias('wand', 'magic_wand')
alias('graduated_filter', 'gradient_mask')
alias('refine', 'refine_mask')
alias('green_screen', 'chroma_key')
alias('remove_bg', 'remove_background')

export const _maskTest = { fillPolygon }
