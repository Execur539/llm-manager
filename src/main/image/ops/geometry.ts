/**
 * Geometry: crop, crop to a ratio, resize, rotate, flip, pad.
 *
 * These change the image's size, so they return a new image and the engine does not limit them to
 * a region (crop's own `region` is where to crop). Resampling is in linear light with colour
 * weighted by opacity, like resize in pixels.ts, so edges neither darken nor bleed.
 */

import { type Img, make, parseColor, resize, toLin, toSrgb } from '../pixels'
import { OpError, num, point, region, rectText, text } from '../args'
import { type Op, register, alias } from '../catalogue'

/** "16:9", "16/9", 1.78, "square", "4x5". Width over height. */
function readRatio(v: unknown): number | null {
  if (typeof v === 'number') return v > 0 ? v : null
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s === 'square') return 1
  const m = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/.exec(s)
  if (m) return Number(m[1]) / Number(m[2])
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : null
}

function cropTo(img: Img, x: number, y: number, w: number, h: number): Img {
  const out = make(w, h)
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * img.w + x) * 4
    out.d.set(img.d.subarray(from, from + w * 4), row * w * 4)
  }
  return out
}

const crop: Op = {
  name: 'crop',
  group: 'geometry',
  summary: 'cut to an area',
  params: ['region: the area to keep: [x, y, w, h] in pixels or fractions, {box: [x0, y0, x1, y1]}, a name ("centre", "top-half") or grid cells ("B2:G7") (required)'],
  example: { region: [0.1, 0.05, 0.8, 0.9] },
  run(img, a, ctx) {
    const r = region(a.region ?? a.box ?? (a.x != null ? a : null), img, null)
    if (!r || r.w < 1 || r.h < 1) throw new OpError('crop needs region: the area to keep')
    ctx.note(`crop: kept ${rectText(r)}.`)
    return cropTo(img, r.x, r.y, r.w, r.h)
  }
}

const cropRatio: Op = {
  name: 'crop_ratio',
  group: 'geometry',
  summary: 'largest crop of an aspect ratio, centred where you say',
  params: [
    'ratio: "16:9", "4:5", "square", or a number, width over height (required)',
    'centre: the point to centre on: [x, y], a name, or a grid cell (the middle)',
    'size: 0 to 1, how much of the largest possible crop to take (1)'
  ],
  example: { ratio: '4:5', centre: [0.5, 0.4] },
  run(img, a, ctx) {
    const ratio = readRatio(a.ratio ?? a.aspect)
    if (!ratio) throw new OpError('crop_ratio needs ratio, e.g. "16:9"')
    const k = num(a, 'size', 1, 0.05, 1)
    let w = img.w
    let h = Math.round(w / ratio)
    if (h > img.h) {
      h = img.h
      w = Math.round(h * ratio)
    }
    w = Math.max(1, Math.min(img.w, Math.round(w * k)))
    h = Math.max(1, Math.min(img.h, Math.round(h * k)))
    const c = point(a.centre ?? a.center ?? a.anchor, img) ?? [img.w / 2, img.h / 2]
    const x = Math.min(img.w - w, Math.max(0, Math.round(c[0] - w / 2)))
    const y = Math.min(img.h - h, Math.max(0, Math.round(c[1] - h / 2)))
    ctx.note(`crop_ratio: kept ${rectText({ x, y, w, h })}.`)
    return cropTo(img, x, y, w, h)
  }
}

function nearest(img: Img, w: number, h: number): Img {
  const out = make(w, h)
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.h - 1, Math.floor(((y + 0.5) * img.h) / h))
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.w - 1, Math.floor(((x + 0.5) * img.w) / w))
      const s = (sy * img.w + sx) * 4
      out.d.set(img.d.subarray(s, s + 4), (y * w + x) * 4)
    }
  }
  return out
}

/** A length as a model gives it: pixels, or "50%" of `of`. */
function length(v: unknown, of: number): number | null {
  if (v == null || v === '') return null
  if (typeof v === 'string' && v.trim().endsWith('%')) return (parseFloat(v) / 100) * of
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

const resizeOp: Op = {
  name: 'resize',
  group: 'geometry',
  summary: 'scale to a size (high-quality Lanczos, or nearest for pixel art)',
  params: [
    'width, height: target in pixels (or "50%"); give one to keep the aspect ratio',
    'scale: a factor (0.5) or "50%", instead of width and height',
    'long_side, short_side: target for the longer or shorter side',
    'fit: with both width and height: "contain" (fit inside, aspect kept), "cover" (fill, then crop the overflow) or "exact" (stretch) (contain)',
    'method: "lanczos" or "nearest" (lanczos)'
  ],
  example: { long_side: 2048 },
  run(img, a, ctx) {
    let w: number | null = length(a.width, img.w)
    let h: number | null = length(a.height, img.h)
    const sc = typeof a.scale === 'string' && a.scale.trim().endsWith('%') ? parseFloat(a.scale) / 100 : num(a, 'scale', 0, 0, 64)
    const long = length(a.long_side ?? a.long_edge ?? a.max, Math.max(img.w, img.h))
    const short = length(a.short_side ?? a.short_edge, Math.min(img.w, img.h))
    let cropAfter: [number, number] | null = null
    if (sc > 0) {
      w = img.w * sc
      h = img.h * sc
    } else if (long || short) {
      const f = long ? long / Math.max(img.w, img.h) : (short as number) / Math.min(img.w, img.h)
      w = img.w * f
      h = img.h * f
    } else if (w && h) {
      const fit = text(a, 'fit', 'contain').toLowerCase()
      if (fit === 'contain') {
        const f = Math.min(w / img.w, h / img.h)
        w = img.w * f
        h = img.h * f
      } else if (fit === 'cover') {
        const f = Math.max(w / img.w, h / img.h)
        cropAfter = [Math.round(w), Math.round(h)]
        w = img.w * f
        h = img.h * f
      }
    } else if (w) h = (img.h * w) / img.w
    else if (h) w = (img.w * h) / img.h
    else throw new OpError('resize needs width, height, scale, long_side or short_side')
    const W = Math.max(1, Math.round(w as number))
    const H = Math.max(1, Math.round(h as number))
    if (W * H > 400_000_000) throw new OpError(`${W}×${H} is too large`)
    let out = text(a, 'method', 'lanczos').toLowerCase().startsWith('near') ? nearest(img, W, H) : resize(img, W, H)
    if (cropAfter) {
      const [cw, ch] = [Math.min(W, cropAfter[0]), Math.min(H, cropAfter[1])]
      out = cropTo(out, Math.floor((W - cw) / 2), Math.floor((H - ch) / 2), cw, ch)
    }
    ctx.note(`resize: ${img.w}×${img.h} → ${out.w}×${out.h}.`)
    return out
  }
}

/** Quarter turns without resampling: k = 1 clockwise, 2 half, 3 anticlockwise. */
function quarter(img: Img, k: number): Img {
  const W = k % 2 ? img.h : img.w
  const H = k % 2 ? img.w : img.h
  const out = make(W, H)
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      let nx: number
      let ny: number
      if (k === 1) [nx, ny] = [img.h - 1 - y, x]
      else if (k === 2) [nx, ny] = [img.w - 1 - x, img.h - 1 - y]
      else [nx, ny] = [y, img.w - 1 - x]
      const s = (y * img.w + x) * 4
      out.d.set(img.d.subarray(s, s + 4), (ny * W + nx) * 4)
    }
  }
  return out
}

/** Catmull-Rom weights for a fractional offset. */
function cubic(t: number, w: Float64Array): void {
  const t2 = t * t
  const t3 = t2 * t
  w[0] = -0.5 * t3 + t2 - 0.5 * t
  w[1] = 1.5 * t3 - 2.5 * t2 + 1
  w[2] = -1.5 * t3 + 2 * t2 + 0.5 * t
  w[3] = 0.5 * t3 - 0.5 * t2
}

const rotate: Op = {
  name: 'rotate',
  group: 'geometry',
  summary: 'turn by any angle (quarter turns are exact)',
  params: [
    'degrees: positive is clockwise (required)',
    'fit: "crop" (largest rectangle of the same shape inside, no empty corners), "expand" (grow the canvas to fit it all) or "same" (keep the size, corners cut off) (crop)',
    'fill: colour for empty corners with expand or same ("transparent")'
  ],
  example: { degrees: -1.5 },
  run(img, a, ctx) {
    const deg = num(a, 'degrees', num(a, 'angle', NaN))
    if (!Number.isFinite(deg)) throw new OpError('rotate needs degrees')
    const norm = ((deg % 360) + 360) % 360
    if (Math.abs(norm - Math.round(norm / 90) * 90) < 1e-9) {
      const k = Math.round(norm / 90) % 4
      return k ? quarter(img, k) : undefined
    }
    const th = (deg * Math.PI) / 180
    const c = Math.cos(th)
    const s = Math.sin(th)
    const ac = Math.abs(c)
    const as = Math.abs(s)
    const fit = text(a, 'fit', 'crop').toLowerCase()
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
    const fill = parseColor(a.fill, [0, 0, 0, 0])
    const fl = [toLin(fill[0]) * fill[3], toLin(fill[1]) * fill[3], toLin(fill[2]) * fill[3], fill[3]]
    // Linear, premultiplied source.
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
        cubic(sx - x0, wx)
        cubic(sy - y0, wy)
        acc.fill(0)
        for (let j = 0; j < 4; j++) {
          const yy = y0 - 1 + j
          for (let i = 0; i < 4; i++) {
            const xx = x0 - 1 + i
            const wgt = wx[i] * wy[j]
            if (xx < 0 || yy < 0 || xx >= img.w || yy >= img.h) {
              for (let k = 0; k < 4; k++) acc[k] += fl[k] * wgt
            } else {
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
    ctx.note(`rotate: ${deg}° (${fit}), ${img.w}×${img.h} → ${W}×${H}.`)
    return out
  }
}

const flip: Op = {
  name: 'flip',
  group: 'geometry',
  summary: 'mirror horizontally or vertically',
  params: ['direction: "horizontal" (left-right), "vertical" (upside down) or "both" (horizontal)'],
  example: { direction: 'horizontal' },
  run(img, a) {
    const d = text(a, 'direction', text(a, 'axis', 'horizontal')).toLowerCase()
    const hz = d.startsWith('h') || d === 'both' || d === 'x'
    const vt = d.startsWith('v') || d === 'both' || d === 'y'
    const out = make(img.w, img.h)
    for (let y = 0; y < img.h; y++) {
      const sy = vt ? img.h - 1 - y : y
      for (let x = 0; x < img.w; x++) {
        const sx = hz ? img.w - 1 - x : x
        const s = (sy * img.w + sx) * 4
        out.d.set(img.d.subarray(s, s + 4), (y * img.w + x) * 4)
      }
    }
    return out
  }
}

const pad: Op = {
  name: 'pad',
  group: 'geometry',
  summary: 'add a border or extend the canvas, by amounts or to a ratio or size',
  params: [
    'all, top, right, bottom, left: border in pixels, or a fraction of the image size',
    'to_ratio: extend to this aspect ratio instead, e.g. "1:1"',
    'to_size: [w, h] to extend to instead',
    'anchor: where the image sits in an extended canvas: a name ("centre", "top-left") (centre)',
    'colour: of the new area ("#ffffff"; "transparent" for none)'
  ],
  example: { to_ratio: '1:1', colour: '#ffffff' },
  run(img, a, ctx) {
    const col = parseColor(a.colour ?? a.color ?? a.fill, [1, 1, 1, 1])
    let t = 0
    let r = 0
    let b = 0
    let l = 0
    const ratio = readRatio(a.to_ratio)
    const size = Array.isArray(a.to_size) && a.to_size.length === 2 ? a.to_size.map(Number) : null
    if (ratio || size) {
      let W = img.w
      let H = img.h
      if (size) [W, H] = [Math.max(img.w, Math.round(size[0])), Math.max(img.h, Math.round(size[1]))]
      else if (ratio && img.w / img.h < ratio) W = Math.round(img.h * ratio)
      else if (ratio) H = Math.round(img.w / ratio)
      const anchor = text(a, 'anchor', 'centre').toLowerCase()
      const fx = anchor.includes('left') ? 0 : anchor.includes('right') ? 1 : 0.5
      const fy = anchor.includes('top') ? 0 : anchor.includes('bottom') ? 1 : 0.5
      l = Math.round((W - img.w) * fx)
      r = W - img.w - l
      t = Math.round((H - img.h) * fy)
      b = H - img.h - t
    } else {
      const side = (k: string, of: number): number => {
        const v = a[k] ?? a.all
        const n = Number(v)
        if (v == null || !Number.isFinite(n) || n < 0) return 0
        return Math.round(n < 1 ? n * of : n)
      }
      t = side('top', img.h)
      b = side('bottom', img.h)
      l = side('left', img.w)
      r = side('right', img.w)
    }
    if (!t && !r && !b && !l) throw new OpError('pad needs amounts (all, top, ...), to_ratio or to_size')
    const W = img.w + l + r
    const H = img.h + t + b
    const out = make(W, H)
    for (let p = 0; p < out.d.length; p += 4) out.d.set(col, p)
    for (let y = 0; y < img.h; y++) out.d.set(img.d.subarray(y * img.w * 4, (y + 1) * img.w * 4), ((y + t) * W + l) * 4)
    ctx.note(`pad: ${img.w}×${img.h} → ${W}×${H}.`)
    return out
  }
}

register([crop, cropRatio, resizeOp, rotate, flip, pad])
alias('scale', 'resize')
alias('rotate_90', 'rotate')
alias('mirror', 'flip')
alias('border', 'pad')
alias('canvas', 'pad')
alias('aspect_crop', 'crop_ratio')
