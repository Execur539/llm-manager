/**
 * The rest of geometry: straighten, perspective fix, lens correction, auto-trim, auto-orient,
 * content-aware resize (seam carving) and tile. All are canvas operations: the engine applies each
 * to every layer, mask and frame, and those that depend on the picture (straighten, auto-trim)
 * resolve their arguments from the flattened image in `plan` first, so every layer gets the same.
 */

import { type Img, clone, lumaPlane, make, parseColor, toLin, toSrgb } from '../pixels'
import { type Args, OpError, num, point, text } from '../args'
import { type Op, register, alias } from '../catalogue'
import { sobel } from './common'

// ------------------------------------------------------------------ rotation (for straighten)

function cubicW(t: number, w: Float64Array): void {
  const t2 = t * t
  const t3 = t2 * t
  w[0] = -0.5 * t3 + t2 - 0.5 * t
  w[1] = 1.5 * t3 - 2.5 * t2 + 1
  w[2] = -1.5 * t3 + 2 * t2 + 0.5 * t
  w[3] = 0.5 * t3 - 0.5 * t2
}

export function rotateImage(img: Img, deg: number, fit: 'crop' | 'expand' | 'same', fill: [number, number, number, number]): Img {
  const th = (deg * Math.PI) / 180
  const c = Math.cos(th)
  const s = Math.sin(th)
  const ac = Math.abs(c)
  const as = Math.abs(s)
  let W = img.w
  let H = img.h
  if (fit === 'expand') {
    W = Math.ceil(img.w * ac + img.h * as)
    H = Math.ceil(img.w * as + img.h * ac)
  } else if (fit === 'crop') {
    const k = Math.min(img.w / (img.w * ac + img.h * as), img.h / (img.w * as + img.h * ac))
    W = Math.max(1, Math.floor(img.w * k))
    H = Math.max(1, Math.floor(img.h * k))
  }
  const fl = [toLin(fill[0]) * fill[3], toLin(fill[1]) * fill[3], toLin(fill[2]) * fill[3], fill[3]]
  const src = new Float32Array(img.d.length)
  for (let p = 0; p < src.length; p += 4) {
    const al = img.d[p + 3]
    src[p] = toLin(img.d[p]) * al
    src[p + 1] = toLin(img.d[p + 1]) * al
    src[p + 2] = toLin(img.d[p + 2]) * al
    src[p + 3] = al
  }
  const out = make(W, H)
  const wx = new Float64Array(4)
  const wy = new Float64Array(4)
  const acc = new Float64Array(4)
  const cx = img.w / 2
  const cy = img.h / 2
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      const dx = X + 0.5 - W / 2
      const dy = Y + 0.5 - H / 2
      const sx = c * dx + s * dy + cx - 0.5
      const sy = -s * dx + c * dy + cy - 0.5
      const x0 = Math.floor(sx)
      const y0 = Math.floor(sy)
      cubicW(sx - x0, wx)
      cubicW(sy - y0, wy)
      acc.fill(0)
      for (let j = 0; j < 4; j++) {
        const yy = y0 - 1 + j
        for (let i = 0; i < 4; i++) {
          const xx = x0 - 1 + i
          const wgt = wx[i] * wy[j]
          if (xx < 0 || yy < 0 || xx >= img.w || yy >= img.h) for (let k = 0; k < 4; k++) acc[k] += fl[k] * wgt
          else {
            const p = (yy * img.w + xx) * 4
            for (let k = 0; k < 4; k++) acc[k] += src[p + k] * wgt
          }
        }
      }
      const o = (Y * W + X) * 4
      const al = Math.min(1, Math.max(0, acc[3]))
      const inv = al > 1e-6 ? 1 / al : 0
      out.d[o] = toSrgb(acc[0] * inv)
      out.d[o + 1] = toSrgb(acc[1] * inv)
      out.d[o + 2] = toSrgb(acc[2] * inv)
      out.d[o + 3] = al
    }
  }
  return out
}

/** The angle, in degrees, that would make the strongest near-horizontal/vertical edges level. */
function detectTilt(img: Img): number {
  const edges = sobel(img)
  const L = lumaPlane(img)
  const w = img.w
  const h = img.h
  const bins = new Float64Array(181) // -45..45 in 0.5 steps
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      if (edges[y * w + x] < 0.15) continue
      const gx = L[y * w + x + 1] - L[y * w + x - 1]
      const gy = L[(y + 1) * w + x] - L[(y - 1) * w + x]
      let ang = (Math.atan2(gy, gx) * 180) / Math.PI
      // Fold to the nearest horizontal/vertical: how far the edge is off axis.
      ang = ((ang % 90) + 90) % 90
      if (ang > 45) ang -= 90
      bins[Math.round((ang + 45) * 2)] += edges[y * w + x]
    }
  }
  let best = 0
  let bi = 90
  for (let i = 0; i < bins.length; i++) if (bins[i] > best) { best = bins[i]; bi = i }
  return bi / 2 - 45
}

const straighten: Op = {
  name: 'straighten',
  group: 'geometry',
  summary: 'level a tilted horizon (give the angle, or let it find one), cropping the empty corners',
  params: ['angle: degrees to rotate; positive is clockwise. Omit to detect it automatically', 'fit: "crop" (no empty corners) or "expand" (keep it all) (crop)'],
  example: { angle: -2.3 },
  async plan(composite, a) {
    let angle = num(a, 'angle', NaN)
    if (!Number.isFinite(angle)) angle = -detectTilt(composite)
    return { ...a, angle }
  },
  run(img, a) {
    const angle = num(a, 'angle', 0)
    if (Math.abs(angle) < 0.02) return
    return rotateImage(img, angle, text(a, 'fit', 'crop') === 'expand' ? 'expand' : 'crop', [0, 0, 0, 0])
  }
}

// ------------------------------------------------------------------ perspective

/** Solve an n×n linear system (Gaussian elimination, partial pivot). */
function solveN(A: number[][], b: number[]): number[] {
  const n = b.length
  const m = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r
    ;[m[col], m[piv]] = [m[piv], m[col]]
    const d = m[col][col] || 1e-12
    for (let cc = col; cc <= n; cc++) m[col][cc] /= d
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const k = m[r][col]
      for (let cc = col; cc <= n; cc++) m[r][cc] -= k * m[col][cc]
    }
  }
  return m.map((row) => row[n])
}

/** Homography mapping the four destination corners back to the four source corners. */
function homography(dst: number[][], src: number[][]): number[] {
  const A: number[][] = []
  const b: number[] = []
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i]
    const [u, v] = src[i]
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u])
    b.push(u)
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v])
    b.push(v)
  }
  return solveN(A, b) // h0..h7, with h8 = 1
}

const perspective: Op = {
  name: 'perspective_fix',
  group: 'geometry',
  summary: 'correct keystone/perspective by mapping four corners to a straight rectangle',
  params: [
    'corners: the four points in the image that should become a rectangle, as [[x,y] top-left, top-right, bottom-right, bottom-left] (required)',
    'width, height: output size (default: the corners\' bounding box)'
  ],
  example: { corners: [[40, 20], [600, 60], [590, 440], [30, 400]] },
  run(img, a) {
    const raw = a.corners ?? a.points
    if (!Array.isArray(raw) || raw.length !== 4) throw new OpError('perspective_fix needs corners: four [x, y] points (top-left, top-right, bottom-right, bottom-left)')
    const src = raw.map((pt) => { const p = point(pt, img); if (!p) throw new OpError(`could not read corner ${JSON.stringify(pt)}`); return p })
    const xs = src.map((p) => p[0])
    const ys = src.map((p) => p[1])
    const W = Math.max(2, Math.round(num(a, 'width', Math.max(...xs) - Math.min(...xs))))
    const H = Math.max(2, Math.round(num(a, 'height', Math.max(...ys) - Math.min(...ys))))
    const dst = [[0, 0], [W, 0], [W, H], [0, H]]
    const h = homography(dst, src)
    const out = make(W, H)
    const s = [0, 0, 0, 0]
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const den = h[6] * x + h[7] * y + 1
        const sx = (h[0] * x + h[1] * y + h[2]) / den
        const sy = (h[3] * x + h[4] * y + h[5]) / den
        sampleLin(img, sx, sy, s)
        out.d.set(s, (y * W + x) * 4)
      }
    }
    return out
  }
}

/** Bilinear sample returning encoded RGBA, transparent outside. */
function sampleLin(img: Img, x: number, y: number, out: number[]): void {
  if (x < -1 || y < -1 || x > img.w || y > img.h) {
    out[0] = out[1] = out[2] = out[3] = 0
    return
  }
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const tx = x - x0
  const ty = y - y0
  const g = (xx: number, yy: number, c: number): number => {
    const cx = Math.min(img.w - 1, Math.max(0, xx))
    const cy = Math.min(img.h - 1, Math.max(0, yy))
    const p = (cy * img.w + cx) * 4
    const a = img.d[p + 3]
    return c === 3 ? a : toLin(img.d[p + c]) * a
  }
  for (let c = 0; c < 4; c++) {
    const top = g(x0, y0, c) * (1 - tx) + g(x0 + 1, y0, c) * tx
    const bot = g(x0, y0 + 1, c) * (1 - tx) + g(x0 + 1, y0 + 1, c) * tx
    out[c] = top * (1 - ty) + bot * ty
  }
  const a = out[3]
  const inv = a > 1e-6 ? 1 / a : 0
  out[0] = toSrgb(out[0] * inv)
  out[1] = toSrgb(out[1] * inv)
  out[2] = toSrgb(out[2] * inv)
}

const lens: Op = {
  name: 'lens_correction',
  group: 'geometry',
  summary: 'correct barrel or pincushion distortion from a wide lens',
  params: ['amount: -100 (fix pincushion) to 100 (fix barrel); positive pulls the edges in (0)', 'zoom: 0 to 100, crop in to hide the curved border (auto)'],
  example: { amount: 30 },
  run(img, a) {
    const k = num(a, 'amount', 0, -100, 100) / 100
    if (!k) return
    const W = img.w
    const H = img.h
    const cx = W / 2
    const cy = H / 2
    const norm = Math.hypot(cx, cy)
    const zoom = 1 + Math.abs(k) * 0.18 * (num(a, 'zoom', 100, 0, 100) / 100)
    const out = make(W, H)
    const s = [0, 0, 0, 0]
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let dx = (x - cx) / norm / zoom
        let dy = (y - cy) / norm / zoom
        const r2 = dx * dx + dy * dy
        const f = 1 + k * r2
        dx *= f
        dy *= f
        sampleLin(img, dx * norm + cx, dy * norm + cy, s)
        out.d.set(s, (y * W + x) * 4)
      }
    }
    return out
  }
}

// ------------------------------------------------------------------ auto-trim

const autoTrim: Op = {
  name: 'auto_trim',
  group: 'geometry',
  summary: 'trim a uniform border (scanner edge, matte, letterboxing)',
  params: ['tolerance: 0 to 100, how close to the corner colour still counts as border (4)', 'colour: the border colour to trim (default: sampled from the corners)'],
  example: { tolerance: 5 },
  plan(composite, a) {
    const tol = (num(a, 'tolerance', 4, 0, 100) / 100) * 1.5
    let bg: number[]
    if (a.colour != null || a.color != null) bg = parseColor(a.colour ?? a.color).slice(0, 3)
    else {
      const corners = [0, (composite.w - 1) * 4, (composite.h - 1) * composite.w * 4, (composite.h * composite.w - 1) * 4]
      bg = [0, 1, 2].map((c) => corners.reduce((s, p) => s + composite.d[p + c], 0) / 4)
    }
    const uniform = (x: number, y: number): boolean => {
      const p = (y * composite.w + x) * 4
      if (composite.d[p + 3] < 0.02) return true
      return Math.abs(composite.d[p] - bg[0]) < tol && Math.abs(composite.d[p + 1] - bg[1]) < tol && Math.abs(composite.d[p + 2] - bg[2]) < tol
    }
    let top = 0
    let bottom = composite.h - 1
    let left = 0
    let right = composite.w - 1
    const rowUniform = (y: number): boolean => { for (let x = 0; x < composite.w; x++) if (!uniform(x, y)) return false; return true }
    const colUniform = (x: number): boolean => { for (let y = 0; y < composite.h; y++) if (!uniform(x, y)) return false; return true }
    while (top < bottom && rowUniform(top)) top++
    while (bottom > top && rowUniform(bottom)) bottom--
    while (left < right && colUniform(left)) left++
    while (right > left && colUniform(right)) right--
    return { ...a, _rect: [left, top, right - left + 1, bottom - top + 1] }
  },
  run(img, a, ctx) {
    const r = a._rect as number[] | undefined
    if (!r || (r[0] === 0 && r[1] === 0 && r[2] === img.w && r[3] === img.h)) {
      ctx.note('auto_trim: no uniform border found.')
      return
    }
    const [x, y, w, h] = r
    if (w < 1 || h < 1) return
    const out = make(w, h)
    for (let yy = 0; yy < h; yy++) out.d.set(img.d.subarray(((y + yy) * img.w + x) * 4, ((y + yy) * img.w + x + w) * 4), yy * w * 4)
    ctx.note(`auto_trim: trimmed to ${w}×${h}.`)
    return out
  }
}

const autoOrient: Op = {
  name: 'auto_orient',
  group: 'geometry',
  summary: 'apply an EXIF orientation (1-8), or a plain turn',
  params: ['orientation: an EXIF value 1-8', 'rotate: 90, 180 or 270 instead', 'flip: "horizontal" or "vertical"'],
  example: { rotate: 90 },
  run(img, a, ctx) {
    const o = Math.round(num(a, 'orientation', 0, 0, 8))
    let rot = num(a, 'rotate', 0)
    let flipH = text(a, 'flip').toLowerCase().startsWith('h')
    let flipV = text(a, 'flip').toLowerCase().startsWith('v')
    if (o) {
      const map: Record<number, [number, boolean, boolean]> = { 1: [0, false, false], 2: [0, true, false], 3: [180, false, false], 4: [0, false, true], 5: [90, true, false], 6: [90, false, false], 7: [270, true, false], 8: [270, false, false] }
      ;[rot, flipH, flipV] = map[o] ?? [0, false, false]
    }
    if (!rot && !flipH && !flipV) {
      ctx.note('auto_orient: images are already turned upright when opened; nothing to do.')
      return
    }
    let out = img
    if (rot) out = rotateImage(out, rot, 'expand', [0, 0, 0, 0])
    if (flipH || flipV) {
      const f = make(out.w, out.h)
      for (let y = 0; y < out.h; y++) for (let x = 0; x < out.w; x++) { const sx = flipH ? out.w - 1 - x : x; const sy = flipV ? out.h - 1 - y : y; f.d.set(out.d.subarray((sy * out.w + sx) * 4, (sy * out.w + sx) * 4 + 4), (y * out.w + x) * 4) }
      out = f
    }
    return out
  }
}

// ------------------------------------------------------------------ seam carving

const contentAwareResize: Op = {
  name: 'content_aware_resize',
  group: 'geometry',
  summary: 'change the width or height by removing the least important seams, keeping subjects intact',
  params: ['width: target width in pixels (fewer than now)', 'height: target height in pixels (fewer than now)'],
  example: { width: 800 },
  run(img, a, ctx) {
    let cur = img
    const targetW = Math.round(num(a, 'width', cur.w, 1, cur.w))
    if (targetW < cur.w) cur = carve(cur, cur.w - targetW, false)
    const targetH = Math.round(num(a, 'height', cur.h, 1, cur.h))
    if (targetH < cur.h) cur = carve(cur, cur.h - targetH, true)
    if (num(a, 'width', cur.w) > img.w || num(a, 'height', cur.h) > img.h) ctx.note('content_aware_resize shrinks by seam carving; to enlarge, use resize.')
    ctx.note(`content_aware_resize: ${img.w}×${img.h} → ${cur.w}×${cur.h}.`)
    return cur
  }
}

/** Remove `count` low-energy seams, vertical by default (reduces width); transpose for horizontal. */
function carve(img: Img, count: number, horizontal: boolean): Img {
  let work = horizontal ? transpose(img) : clone(img)
  for (let n = 0; n < count; n++) work = removeSeam(work)
  return horizontal ? transpose(work) : work
}

function transpose(img: Img): Img {
  const out = make(img.h, img.w)
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) out.d.set(img.d.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4), (x * img.h + y) * 4)
  return out
}

function removeSeam(img: Img): Img {
  const w = img.w
  const h = img.h
  const energy = sobel(img)
  const cost = new Float64Array(w * h)
  const back = new Int8Array(w * h)
  for (let x = 0; x < w; x++) cost[x] = energy[x]
  for (let y = 1; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = cost[(y - 1) * w + x]
      let dir = 0
      if (x > 0 && cost[(y - 1) * w + x - 1] < best) { best = cost[(y - 1) * w + x - 1]; dir = -1 }
      if (x < w - 1 && cost[(y - 1) * w + x + 1] < best) { best = cost[(y - 1) * w + x + 1]; dir = 1 }
      cost[y * w + x] = energy[y * w + x] + best
      back[y * w + x] = dir
    }
  }
  let bx = 0
  let bc = Infinity
  for (let x = 0; x < w; x++) if (cost[(h - 1) * w + x] < bc) { bc = cost[(h - 1) * w + x]; bx = x }
  const out = make(w - 1, h)
  for (let y = h - 1; y >= 0; y--) {
    let o = y * (w - 1) * 4
    for (let x = 0; x < w; x++) {
      if (x === bx) continue
      out.d.set(img.d.subarray((y * w + x) * 4, (y * w + x) * 4 + 4), o)
      o += 4
    }
    bx += back[y * w + bx]
    bx = Math.min(w - 1, Math.max(0, bx))
  }
  return out
}

const tile: Op = {
  name: 'tile',
  group: 'geometry',
  summary: 'repeat the image in a grid (a bigger canvas)',
  params: ['across: columns (2)', 'down: rows (2)'],
  example: { across: 3, down: 2 },
  run(img, a) {
    const nx = Math.round(num(a, 'across', 2, 1, 50))
    const ny = Math.round(num(a, 'down', 2, 1, 50))
    const out = make(img.w * nx, img.h * ny)
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) for (let y = 0; y < img.h; y++) out.d.set(img.d.subarray(y * img.w * 4, (y + 1) * img.w * 4), ((ty * img.h + y) * out.w + tx * img.w) * 4)
    return out
  }
}

register([straighten, perspective, lens, autoTrim, autoOrient, contentAwareResize, tile])
alias('deskew', 'straighten')
alias('perspective', 'perspective_fix')
alias('keystone', 'perspective_fix')
alias('distortion', 'lens_correction')
alias('undistort', 'lens_correction')
alias('trim', 'auto_trim')
alias('auto_crop', 'auto_trim')
alias('seam_carve', 'content_aware_resize')
alias('liquid_resize', 'content_aware_resize')

export const _geo2Test = { detectTilt, homography, carve, rotateImage }
