/**
 * Text and drawing: text (with outline, shadow, wrapping, rotation and curves), watermarks, shapes
 * and lines, fills and gradients, brush strokes and arrows. All paint onto the active layer in place.
 */

import { type Img, blurPlane, make, parseColor, toLin, toSrgb } from '../pixels'
import { type Args, OpError, amount, num, point, region, text } from '../args'
import { paint } from '../blend'
import { type Op, register, alias } from '../catalogue'
import { GLYPH_H, GLYPH_W, glyph } from './font'
import { rotateImage } from './geometry2'

// ------------------------------------------------------------------ text layout

const SS = 2 // supersample for smoother edges

/** A coverage plane (0..1) of some text, its own size, laid out with wrapping. */
function textCoverage(content: string, scale: number, bold: boolean, maxWidth: number, lineHeight: number): { cov: Float32Array; w: number; h: number } {
  const advance = GLYPH_W + 1
  const words = content.split('\n')
  const lines: string[] = []
  for (const para of words) {
    if (!maxWidth) { lines.push(para); continue }
    let line = ''
    for (const word of para.split(' ')) {
      const trial = line ? `${line} ${word}` : word
      if (trial.length * advance * scale > maxWidth && line) { lines.push(line); line = word }
      else line = trial
    }
    lines.push(line)
  }
  const cols = Math.max(1, ...lines.map((l) => l.length))
  const lineStepRows = GLYPH_H * lineHeight
  const w = Math.max(1, Math.round(cols * advance * scale))
  const h = Math.max(1, Math.round(lines.length * lineStepRows * scale + GLYPH_H * scale * (lineHeight - 1)))
  const hw = w * SS
  const hh = h * SS
  const hi = new Uint8Array(hw * hh)
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    const baseRow = li * lineStepRows * scale
    for (let ci = 0; ci < line.length; ci++) {
      const g = glyph(line[ci])
      const gx0 = ci * advance * scale
      for (let gy = 0; gy < GLYPH_H; gy++) {
        for (let gxp = 0; gxp < GLYPH_W; gxp++) {
          const ink = g[gy][gxp] === '1' || (bold && gxp > 0 && g[gy][gxp - 1] === '1')
          if (!ink) continue
          const px0 = Math.round((gx0 + gxp * scale) * SS)
          const py0 = Math.round((baseRow + gy * scale) * SS)
          const px1 = Math.round((gx0 + (gxp + 1) * scale) * SS)
          const py1 = Math.round((baseRow + (gy + 1) * scale) * SS)
          for (let y = py0; y < py1 && y < hh; y++) for (let x = px0; x < px1 && x < hw; x++) hi[y * hw + x] = 1
        }
      }
    }
  }
  const cov = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) s += hi[(y * SS + sy) * hw + (x * SS + sx)]
    cov[y * w + x] = s / (SS * SS)
  }
  return { cov, w, h }
}

/** Composite a small coverage block onto a canvas-sized plane at (ox, oy). */
function stamp(dst: Float32Array, dw: number, dh: number, src: Float32Array, sw: number, sh: number, ox: number, oy: number): void {
  for (let y = 0; y < sh; y++) {
    const cy = oy + y
    if (cy < 0 || cy >= dh) continue
    for (let x = 0; x < sw; x++) {
      const cx = ox + x
      if (cx < 0 || cx >= dw) continue
      dst[cy * dw + cx] = Math.max(dst[cy * dw + cx], src[y * sw + x])
    }
  }
}

function anchorXY(align: string, vAlign: string, bx: number, by: number, bw: number, bh: number, tw: number, th: number): [number, number] {
  let x = bx
  if (align === 'center' || align === 'centre') x = bx + (bw - tw) / 2
  else if (align === 'right') x = bx + bw - tw
  let y = by
  if (vAlign === 'middle' || vAlign === 'center' || vAlign === 'centre') y = by + (bh - th) / 2
  else if (vAlign === 'bottom') y = by + bh - th
  return [Math.round(x), Math.round(y)]
}

const textOp: Op = {
  name: 'text',
  group: 'draw',
  summary: 'draw text, with outline, shadow, wrapping, rotation or a curve',
  params: [
    'text: the words (required). Use \\n for line breaks',
    'at: where to put it (a point, name or grid cell); align/valign position within it (centre)',
    'size: text height in pixels (32)',
    'colour: the text colour ("#ffffff")',
    'align: left, centre or right (left); valign: top, middle, bottom',
    'bold: true for heavier strokes',
    'max_width: wrap to this width in pixels',
    'outline: an outline colour; outline_width: in pixels (2)',
    'shadow: true or a colour; shadow_offset: [dx, dy]; shadow_blur: pixels',
    'angle: rotate the text, degrees',
    'curve: bend along an arc of this radius in pixels (positive bows up)',
    'opacity: 0 to 100 (100)'
  ],
  example: { text: 'HELLO', at: 'centre', size: 64, colour: '#ffffff', outline: '#000000' },
  run(img, a) {
    const content = text(a, 'text')
    if (!content) throw new OpError('text needs text')
    const size = num(a, 'size', 32, 1, 4000)
    const scale = size / GLYPH_H
    const bold = a.bold === true || a.bold === 'true'
    const colour = parseColor(a.colour ?? a.color, [1, 1, 1, 1])
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const lineHeight = num(a, 'line_height', 1.3, 0.5, 4)
    const maxWidth = num(a, 'max_width', 0, 0)
    const built = textCoverage(content, scale, bold, maxWidth, lineHeight)
    let cov = built.cov
    let tw = built.w
    let th = built.h
    // Curve: re-lay the single line of glyphs along an arc.
    const curve = num(a, 'curve', 0)
    if (curve && !content.includes('\n')) {
      const bent = curveText(content, scale, bold, curve)
      cov = bent.cov
      tw = bent.w
      th = bent.h
    }
    // Position.
    const box = region(a.at, img, null)
    const [bx, by, bw, bh] = box ? [box.x, box.y, box.w, box.h] : [0, 0, img.w, img.h]
    const align = text(a, 'align', box && box.w < img.w ? 'left' : 'centre').toLowerCase()
    const valign = text(a, 'valign', 'middle').toLowerCase()
    let [ox, oy] = anchorXY(align, valign, bx, by, bw, bh, tw, th)
    // A canvas-sized coverage for the text (so rotation and placement compose cleanly).
    const place = (plane: Float32Array, pw: number, ph: number, px: number, py: number): Float32Array => {
      const full = new Float32Array(img.w * img.h)
      stamp(full, img.w, img.h, plane, pw, ph, px, py)
      return full
    }
    let textPlane = place(cov, tw, th, ox, oy)
    const angle = num(a, 'angle', 0)
    if (angle) {
      // Rotate just the text block, then re-place centred on where it was.
      const asImg = planeToImg(cov, tw, th)
      const rot = rotateImage(asImg, angle, 'expand', [0, 0, 0, 0])
      const rc = imgAlpha(rot)
      ;[ox, oy] = [Math.round(bx + (bw - rot.w) / 2), Math.round(by + (bh - rot.h) / 2)]
      if (align === 'left') ox = bx
      textPlane = place(rc, rot.w, rot.h, ox, oy)
    }
    // Shadow first (under), then outline, then the fill.
    if (a.shadow != null && a.shadow !== false) {
      const sc = typeof a.shadow === 'string' ? parseColor(a.shadow) : [0, 0, 0, 1]
      const off = Array.isArray(a.shadow_offset) ? a.shadow_offset.map(Number) : [Math.round(size * 0.08), Math.round(size * 0.08)]
      const blurPx = num(a, 'shadow_blur', Math.max(1, size * 0.08), 0)
      const shifted = new Float32Array(img.w * img.h)
      stampShift(shifted, textPlane, img.w, img.h, off[0] | 0, off[1] | 0)
      const soft = blurPx > 0 ? blurPlane(shifted, img.w, img.h, blurPx / 2) : shifted
      paintPlane(img, soft, sc as [number, number, number, number], op * 0.7)
    }
    if (a.outline != null) {
      const oc = parseColor(a.outline, [0, 0, 0, 1])
      const ow = num(a, 'outline_width', 2, 0.5, 50)
      const grown = blurPlane(textPlane, img.w, img.h, ow / 2)
      const outline = new Float32Array(grown.length)
      for (let i = 0; i < grown.length; i++) outline[i] = Math.min(1, grown[i] * 2.2)
      paintPlane(img, outline, oc as [number, number, number, number], op)
    }
    paintPlane(img, textPlane, colour as [number, number, number, number], op)
  }
}

function curveText(content: string, scale: number, bold: boolean, radius: number): { cov: Float32Array; w: number; h: number } {
  const advance = (GLYPH_W + 1) * scale
  const gw = GLYPH_W * scale
  const gh = GLYPH_H * scale
  const total = content.length * advance
  const r = Math.abs(radius)
  const dir = radius >= 0 ? -1 : 1
  const arc = total / r // radians spanned
  const outR = r + gh
  const w = Math.ceil(2 * outR * Math.sin(Math.min(Math.PI, arc) / 2) + gw * 2)
  const h = Math.ceil(outR - r * Math.cos(Math.min(Math.PI, arc) / 2) + gh * 2) + gh
  const cov = new Float32Array(Math.max(1, w) * Math.max(1, h))
  const cx = w / 2
  const cy = dir < 0 ? h - gh : gh
  for (let ci = 0; ci < content.length; ci++) {
    const g = glyph(content[ci])
    const a0 = (-arc / 2 + ((ci + 0.5) * advance) / r) * dir
    const px = cx + (r + gh / 2) * Math.sin(a0)
    const py = cy - dir * (r + gh / 2) * Math.cos(a0)
    for (let gy = 0; gy < GLYPH_H; gy++) for (let gxp = 0; gxp < GLYPH_W; gxp++) {
      if (!(g[gy][gxp] === '1' || (bold && gxp > 0 && g[gy][gxp - 1] === '1'))) continue
      for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
        const lx = (gxp + 0.5) * scale + sx - gw / 2
        const ly = (gy + 0.5) * scale + sy - gh / 2
        const rx = Math.round(px + lx * Math.cos(a0) - ly * Math.sin(a0) * dir)
        const ry = Math.round(py + lx * Math.sin(a0) + ly * Math.cos(a0) * dir)
        if (rx >= 0 && ry >= 0 && rx < w && ry < h) cov[ry * w + rx] = 1
      }
    }
  }
  return { cov, w: Math.max(1, w), h: Math.max(1, h) }
}

function planeToImg(cov: Float32Array, w: number, h: number): Img {
  const img = make(w, h)
  for (let i = 0; i < cov.length; i++) { img.d[i * 4] = img.d[i * 4 + 1] = img.d[i * 4 + 2] = 1; img.d[i * 4 + 3] = cov[i] }
  return img
}
function imgAlpha(img: Img): Float32Array {
  const m = new Float32Array(img.w * img.h)
  for (let i = 0; i < m.length; i++) m[i] = img.d[i * 4 + 3]
  return m
}
function stampShift(dst: Float32Array, src: Float32Array, w: number, h: number, dx: number, dy: number): void {
  for (let y = 0; y < h; y++) { const sy = y - dy; if (sy < 0 || sy >= h) continue; for (let x = 0; x < w; x++) { const sx = x - dx; if (sx < 0 || sx >= w) continue; dst[y * w + x] = src[sy * w + sx] } }
}
function paintPlane(img: Img, cov: Float32Array, rgba: [number, number, number, number], opacity: number): void {
  paint(img, cov, rgba, 'normal', opacity)
}

// ------------------------------------------------------------------ shapes, fills, strokes

const shape: Op = {
  name: 'shape',
  group: 'draw',
  summary: 'draw a rectangle, ellipse, line or polygon, with a fill and/or an outline',
  params: [
    'shape: "rectangle", "ellipse", "line" or "polygon" (rectangle)',
    'region: for rectangle/ellipse: [x, y, w, h], a name or grid cells',
    'points: for line/polygon: [[x, y], ...]',
    'fill: fill colour (none for line)',
    'stroke: outline colour; stroke_width: in pixels (3)',
    'radius: rounded corners for a rectangle, in pixels',
    'opacity: 0 to 100 (100)'
  ],
  example: { shape: 'rectangle', region: 'B2:E5', stroke: '#ff3030', stroke_width: 4 },
  run(img, a) {
    const kind = text(a, 'shape', a.points ? 'polygon' : 'rectangle').toLowerCase()
    const fill = a.fill != null ? parseColor(a.fill) : null
    const stroke = a.stroke != null ? parseColor(a.stroke) : kind === 'line' || kind === 'polygon' ? parseColor(a.colour ?? a.color ?? '#000000') : null
    const sw = num(a, 'stroke_width', 3, 0.5, 500)
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const cov = new Float32Array(img.w * img.h)
    if (kind === 'line' || kind === 'polygon') {
      const pts = (a.points as unknown[] | undefined)?.map((p) => point(p, img)).filter(Boolean) as [number, number][] | undefined
      if (!pts || pts.length < 2) throw new OpError(`${kind} needs points`)
      if (fill && kind === 'polygon') { fillPoly(cov, img.w, img.h, pts); paintPlane(img, cov, fill as [number, number, number, number], op); cov.fill(0) }
      const loop = kind === 'polygon'
      for (let i = 0; i + 1 < pts.length + (loop ? 1 : 0); i++) line(cov, img.w, img.h, pts[i], pts[(i + 1) % pts.length], sw)
      if (stroke) paintPlane(img, cov, stroke as [number, number, number, number], op)
      return
    }
    const r = region(a.region, img, null)
    if (!r || !r.w) throw new OpError(`${kind} needs region`)
    const round = num(a, 'radius', 0, 0)
    const inside = (x: number, y: number): number => {
      if (kind.startsWith('ell') || kind.startsWith('circ')) { const dx = (x + 0.5 - (r.x + r.w / 2)) / (r.w / 2); const dy = (y + 0.5 - (r.y + r.h / 2)) / (r.h / 2); return dx * dx + dy * dy <= 1 ? 1 : 0 }
      if (round > 0) { const rx = Math.min(round, r.w / 2); const ry = Math.min(round, r.h / 2); const ix = Math.max(r.x + rx - x, x - (r.x + r.w - rx), 0); const iy = Math.max(r.y + ry - y, y - (r.y + r.h - ry), 0); return Math.hypot(ix, iy) <= rx ? 1 : 0 }
      return 1
    }
    if (fill) { for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) cov[y * img.w + x] = inside(x, y); paintPlane(img, cov, fill as [number, number, number, number], op); cov.fill(0) }
    if (stroke) {
      const half = sw / 2
      for (let y = Math.max(0, r.y - half); y < Math.min(img.h, r.y + r.h + half); y++) for (let x = Math.max(0, r.x - half); x < Math.min(img.w, r.x + r.w + half); x++) {
        const onEdge = inside(x, y) !== inside(Math.min(img.w - 1, x + 1), y) || inside(x, y) !== inside(x, Math.min(img.h - 1, y + 1)) || x < r.x + half || x > r.x + r.w - half || y < r.y + half || y > r.y + r.h - half
        const within = x >= r.x - half && x <= r.x + r.w + half && y >= r.y - half && y <= r.y + r.h + half
        if (within && (kind.startsWith('rect') ? (x <= r.x + half || x >= r.x + r.w - half || y <= r.y + half || y >= r.y + r.h - half) && inside(x, y) : onEdge)) cov[y * img.w + x] = 1
      }
      if (sw > 1) { const b = blurPlane(cov, img.w, img.h, 0.5); for (let i = 0; i < cov.length; i++) cov[i] = Math.max(cov[i], b[i] > 0.3 ? 1 : 0) }
      paintPlane(img, cov, stroke as [number, number, number, number], op)
    }
  }
}

function line(cov: Float32Array, w: number, h: number, a: [number, number], b: [number, number], width: number): void {
  const half = width / 2
  const minX = Math.max(0, Math.floor(Math.min(a[0], b[0]) - half))
  const maxX = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0]) + half))
  const minY = Math.max(0, Math.floor(Math.min(a[1], b[1]) - half))
  const maxY = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1]) + half))
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy || 1
  for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2))
    const d = Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy))
    if (d <= half) cov[y * w + x] = Math.max(cov[y * w + x], Math.min(1, half - d + 0.5))
  }
}

function fillPoly(cov: Float32Array, w: number, h: number, pts: [number, number][]): void {
  let minY = h
  let maxY = 0
  for (const [, y] of pts) { minY = Math.min(minY, y); maxY = Math.max(maxY, y) }
  for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(h - 1, Math.ceil(maxY)); y++) {
    const xs: number[] = []
    for (let i = 0; i < pts.length; i++) { const [x1, y1] = pts[i]; const [x2, y2] = pts[(i + 1) % pts.length]; if ((y1 <= y + 0.5 && y2 > y + 0.5) || (y2 <= y + 0.5 && y1 > y + 0.5)) xs.push(x1 + ((y + 0.5 - y1) / (y2 - y1)) * (x2 - x1)) }
    xs.sort((p, q) => p - q)
    for (let i = 0; i + 1 < xs.length; i += 2) for (let x = Math.max(0, Math.ceil(xs[i])); x < Math.min(w, Math.ceil(xs[i + 1])); x++) cov[y * w + x] = 1
  }
}

const fillOp: Op = {
  name: 'fill',
  group: 'draw',
  summary: 'fill a region or a mask with a colour or a gradient',
  params: ['colour: a solid colour', 'gradient: ["#a", "#b", ...] for a gradient instead', 'type: for a gradient, "linear" or "radial" (linear)', 'angle: gradient direction in degrees (90, top to bottom)', 'region/mask: where to fill', 'opacity: 0 to 100 (100)'],
  example: { colour: '#101418', region: 'whole' },
  run(img, a, ctx) {
    const r = region(a.region, img, { x: 0, y: 0, w: img.w, h: img.h })!
    const maskName = a.mask != null ? text(a, 'mask') : null
    const mask = maskName ? ctx.mask(maskName) : null
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const grad = (a.gradient ?? a.colours ?? a.colors) as unknown[] | undefined
    const stops = Array.isArray(grad) && grad.length >= 2 ? grad.map((c) => parseColor(c)) : null
    const solid = !stops ? parseColor(a.colour ?? a.color, [0, 0, 0, 1]) : null
    const radial = text(a, 'type', 'linear').toLowerCase().startsWith('rad')
    const ang = (num(a, 'angle', 90) * Math.PI) / 180
    const dx = Math.cos(ang)
    const dy = Math.sin(ang)
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      const i = y * img.w + x
      let k = op
      if (mask) k *= mask[i]
      if (k <= 0) continue
      let col: number[]
      if (stops) {
        let t: number
        if (radial) t = Math.min(1, Math.hypot(x - (r.x + r.w / 2), y - (r.y + r.h / 2)) / (Math.max(r.w, r.h) / 2))
        else t = Math.min(1, Math.max(0, ((x - r.x) / r.w * dx + (y - r.y) / r.h * dy) * 0.5 + 0.5))
        const f = t * (stops.length - 1)
        const s0 = stops[Math.min(stops.length - 1, Math.floor(f))]
        const s1 = stops[Math.min(stops.length - 1, Math.ceil(f))]
        const tt = f - Math.floor(f)
        col = [0, 1, 2, 3].map((c) => s0[c] + (s1[c] - s0[c]) * tt)
      } else col = solid!
      const p = i * 4
      const sa = col[3] * k
      for (let c = 0; c < 3; c++) img.d[p + c] = toSrgb(toLin(img.d[p + c]) * (1 - sa) + toLin(col[c]) * sa)
      img.d[p + 3] = Math.min(1, img.d[p + 3] + sa * (1 - img.d[p + 3]))
    }
  }
}

const stroke: Op = {
  name: 'stroke',
  group: 'draw',
  summary: 'a freehand brush stroke along a path',
  params: ['points: [[x, y], ...] (required)', 'colour: the colour ("#000000")', 'width: in pixels (6)', 'soft: 0 to 100, soft edge (40)', 'opacity: 0 to 100 (100)'],
  example: { points: [[20, 20], [120, 90], [240, 60]], colour: '#ffffff', width: 8 },
  run(img, a) {
    const pts = (a.points as unknown[] | undefined)?.map((p) => point(p, img)).filter(Boolean) as [number, number][] | undefined
    if (!pts || pts.length < 1) throw new OpError('stroke needs points')
    const col = parseColor(a.colour ?? a.color, [0, 0, 0, 1])
    const width = num(a, 'width', 6, 0.5, 500)
    const soft = num(a, 'soft', 40, 0, 100) / 100
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const cov = new Float32Array(img.w * img.h)
    if (pts.length === 1) line(cov, img.w, img.h, pts[0], pts[0], width)
    for (let i = 0; i + 1 < pts.length; i++) line(cov, img.w, img.h, pts[i], pts[i + 1], width)
    if (soft > 0) { const b = blurPlane(cov, img.w, img.h, (width * soft) / 3); for (let i = 0; i < cov.length; i++) cov[i] = Math.max(cov[i], b[i]) }
    paintPlane(img, cov, col as [number, number, number, number], op)
  }
}

const arrow: Op = {
  name: 'arrow',
  group: 'draw',
  summary: 'an arrow, for pointing something out (optionally with a label)',
  params: ['from: the tail point (required)', 'to: the head point (required)', 'colour ("#ff3030")', 'width: in pixels (4)', 'label: text to write at the tail'],
  example: { from: [40, 40], to: [200, 160], colour: '#ff3030' },
  run(img, a) {
    const from = point(a.from, img)
    const to = point(a.to, img)
    if (!from || !to) throw new OpError('arrow needs from and to')
    const col = parseColor(a.colour ?? a.color, [1, 0.19, 0.19, 1])
    const width = num(a, 'width', 4, 1, 100)
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const cov = new Float32Array(img.w * img.h)
    line(cov, img.w, img.h, from, to, width)
    const ang = Math.atan2(to[1] - from[1], to[0] - from[0])
    const head = Math.max(10, width * 3)
    for (const s of [-1, 1]) {
      const hx = to[0] - head * Math.cos(ang + s * 0.5)
      const hy = to[1] - head * Math.sin(ang + s * 0.5)
      line(cov, img.w, img.h, to, [hx, hy], width)
    }
    paintPlane(img, cov, col as [number, number, number, number], op)
    if (a.label != null) {
      const built = textCoverage(text(a, 'label'), num(a, 'size', 24, 6, 400) / GLYPH_H, true, 0, 1.2)
      const full = new Float32Array(img.w * img.h)
      stamp(full, img.w, img.h, built.cov, built.w, built.h, Math.round(from[0]), Math.round(from[1] - built.h - 4))
      paintPlane(img, full, col as [number, number, number, number], op)
    }
  }
}

const watermark: Op = {
  name: 'watermark',
  group: 'draw',
  summary: 'stamp a watermark (text or an image), in a corner or tiled across',
  params: [
    'text: watermark text (or image: a file path)',
    'image: a watermark image file instead of text',
    'position: "bottom-right", a corner name, "centre" or "tile" (bottom-right)',
    'size: text height in pixels (28) or, for an image, its scale 0-100',
    'colour: text colour ("#ffffff")',
    'opacity: 0 to 100 (35)',
    'angle: rotate (0; 30 reads well when tiled)',
    'margin: distance from the edge in pixels (16)'
  ],
  example: { text: '© EXECUR', position: 'bottom-right', opacity: 40 },
  async run(img, a, ctx) {
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 0.35)))
    const pos = text(a, 'position', 'bottom-right').toLowerCase()
    const margin = num(a, 'margin', 16, 0)
    const angle = num(a, 'angle', 0)
    let markPlane: Float32Array
    let mw: number
    let mh: number
    const colour: number[] = parseColor(a.colour ?? a.color, [1, 1, 1, 1])
    let markImg: Img | null = null
    if (a.image != null) {
      markImg = await ctx.load(text(a, 'image'))
      mw = markImg.w
      mh = markImg.h
      markPlane = new Float32Array(0)
    } else {
      const content = text(a, 'text', '© watermark')
      const built = textCoverage(content, num(a, 'size', 28, 6, 1000) / GLYPH_H, true, 0, 1.2)
      markPlane = built.cov
      mw = built.w
      mh = built.h
    }
    const paintAt = (ox: number, oy: number): void => {
      if (markImg) compositeImage(img, markImg, ox, oy, op)
      else { const full = new Float32Array(img.w * img.h); const src = angle ? rotatePlane(markPlane, mw, mh, angle) : { cov: markPlane, w: mw, h: mh }; stamp(full, img.w, img.h, src.cov, src.w, src.h, ox, oy); paintPlane(img, full, colour as [number, number, number, number], op) }
    }
    if (pos === 'tile') {
      const stepX = mw + Math.max(40, mw)
      const stepY = mh + Math.max(40, mh * 2)
      for (let y = -mh; y < img.h; y += stepY) for (let x = -mw; x < img.w; x += stepX) paintAt(x + (((y / stepY) | 0) % 2) * (stepX / 2), y)
    } else {
      const sw = angle ? Math.ceil(mw * Math.abs(Math.cos(angle * Math.PI / 180)) + mh) : mw
      const sh = angle ? Math.ceil(mh + mw * Math.abs(Math.sin(angle * Math.PI / 180))) : mh
      let ox = img.w - sw - margin
      let oy = img.h - sh - margin
      if (pos.includes('left')) ox = margin
      if (pos.includes('top')) oy = margin
      if (pos === 'centre' || pos === 'center') { ox = (img.w - sw) / 2; oy = (img.h - sh) / 2 }
      paintAt(Math.round(ox), Math.round(oy))
    }
  }
}

function rotatePlane(cov: Float32Array, w: number, h: number, deg: number): { cov: Float32Array; w: number; h: number } {
  const img = planeToImg(cov, w, h)
  const rot = rotateImage(img, deg, 'expand', [0, 0, 0, 0])
  return { cov: imgAlpha(rot), w: rot.w, h: rot.h }
}

function compositeImage(dst: Img, src: Img, ox: number, oy: number, opacity: number): void {
  for (let y = 0; y < src.h; y++) { const cy = oy + y; if (cy < 0 || cy >= dst.h) continue; for (let x = 0; x < src.w; x++) { const cx = ox + x; if (cx < 0 || cx >= dst.w) continue; const sp = (y * src.w + x) * 4; const dp = (cy * dst.w + cx) * 4; const sa = src.d[sp + 3] * opacity; if (sa <= 0) continue; for (let c = 0; c < 3; c++) dst.d[dp + c] = toSrgb(toLin(dst.d[dp + c]) * (1 - sa) + toLin(src.d[sp + c]) * sa); dst.d[dp + 3] = Math.min(1, dst.d[dp + 3] + sa * (1 - dst.d[dp + 3])) } }
}

register([textOp, shape, fillOp, stroke, arrow, watermark])
alias('write', 'text')
alias('caption', 'text')
alias('rectangle', 'shape')
alias('ellipse', 'shape')
alias('circle', 'shape')
alias('line', 'shape')
alias('polygon', 'shape')
alias('draw', 'shape')
alias('brush', 'stroke')
alias('annotate', 'arrow')
alias('gradient', 'fill')

