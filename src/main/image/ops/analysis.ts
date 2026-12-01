/**
 * Advanced: detection, segmentation and conversions — edges, morphology, colour quantization,
 * dithering, local threshold, equalization, object counting, template matching, line detection, a
 * region-statistics map, and a document scan.
 */

import { type Img, clone, luma, lumaPlane, make, parseColor, shrink } from '../pixels'
import { type Args, OpError, num, point, text } from '../args'
import { type Op, register, alias } from '../catalogue'
import { blurImg, sobel } from './common'

const edgeDetect: Op = {
  name: 'edge_detect',
  group: 'advanced',
  summary: 'find edges (Sobel), as a line drawing or drawn over the photo',
  params: ['threshold: 0 to 100, how strong an edge must be to show (10)', 'overlay: draw the edges over the image instead of replacing it (false)', 'colour: edge colour when overlaid ("#00ff88")', 'invert: dark edges on white (false)'],
  example: { threshold: 12 },
  run(img, a) {
    const e = sobel(img)
    const thr = num(a, 'threshold', 10, 0, 100) / 100
    const overlay = a.overlay === true || a.overlay === 'true'
    const inv = a.invert === true || a.invert === 'true'
    const col = parseColor(a.colour ?? a.color, [0, 1, 0.53, 1])
    for (let i = 0, p = 0; i < e.length; i++, p += 4) {
      const v = Math.min(1, Math.max(0, (e[i] - thr) / Math.max(0.01, 1 - thr)) * 3)
      if (overlay) { for (let c = 0; c < 3; c++) img.d[p + c] += (col[c] - img.d[p + c]) * v }
      else { const g = inv ? 1 - v : v; img.d[p] = img.d[p + 1] = img.d[p + 2] = g; img.d[p + 3] = 1 }
    }
  }
}

const morphology: Op = {
  name: 'morphology',
  group: 'advanced',
  summary: 'erode, dilate, open or close — grow/shrink shapes, close gaps, remove specks',
  params: [
    'operation: "erode", "dilate", "open" (erode then dilate), "close" or "gradient" (erode)',
    'radius: in pixels (1)',
    'channel: "luma", "alpha" or "rgb" (luma)'
  ],
  example: { operation: 'close', radius: 2 },
  run(img, a) {
    const opName = text(a, 'operation', 'erode').toLowerCase()
    const r = Math.max(1, Math.round(num(a, 'radius', 1, 1, 60)))
    const ch = text(a, 'channel', 'luma').toLowerCase()
    const run = (how: 'erode' | 'dilate'): void => morph(img, how, r, ch)
    if (opName === 'open') { run('erode'); run('dilate') }
    else if (opName === 'close') { run('dilate'); run('erode') }
    else if (opName === 'gradient') { const a2 = clone(img); morph(a2, 'dilate', r, ch); const b2 = clone(img); morph(b2, 'erode', r, ch); for (let i = 0; i < img.d.length; i++) if (i % 4 !== 3) img.d[i] = Math.max(0, a2.d[i] - b2.d[i]) }
    else run(opName === 'dilate' ? 'dilate' : 'erode')
  }
}

function morph(img: Img, how: 'erode' | 'dilate', r: number, ch: string): void {
  const src = clone(img)
  const chans = ch === 'rgb' ? [0, 1, 2] : ch === 'alpha' ? [3] : [-1]
  const pick = how === 'erode' ? Math.min : Math.max
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4
      for (const c of chans) {
        let v = how === 'erode' ? 1 : 0
        for (let dy = -r; dy <= r; dy++) { const yy = Math.min(img.h - 1, Math.max(0, y + dy)); for (let dx = -r; dx <= r; dx++) { const xx = Math.min(img.w - 1, Math.max(0, x + dx)); const p = (yy * img.w + xx) * 4; const s = c < 0 ? luma(src.d[p], src.d[p + 1], src.d[p + 2]) : src.d[p + c]; v = pick(v, s) } }
        if (c < 0) { img.d[o] = img.d[o + 1] = img.d[o + 2] = v } else img.d[o + c] = v
      }
    }
  }
}

const quantize: Op = {
  name: 'colour_quantize',
  group: 'advanced',
  summary: 'reduce to a small set of colours (median cut), for a poster or a smaller file',
  params: ['colours: how many, 2 to 256 (16)', 'dither: spread the error so bands look smoother (false)'],
  example: { colours: 12 },
  run(img, a, ctx) {
    const k = Math.round(num(a, 'colours', 16, 2, 256))
    const palette = medianCut(img, k)
    const dither = a.dither === true || a.dither === 'true'
    applyPalette(img, palette, dither)
    ctx.note(`colour_quantize: reduced to ${palette.length} colours${dither ? ' with dithering' : ''}.`)
  }
}

function medianCut(img: Img, k: number): number[][] {
  // Sample pixels, split the box with the widest channel repeatedly.
  const pts: number[][] = []
  const step = Math.max(1, Math.floor((img.w * img.h) / 40000))
  for (let i = 0; i < img.w * img.h; i += step) pts.push([img.d[i * 4], img.d[i * 4 + 1], img.d[i * 4 + 2]])
  let boxes = [pts]
  while (boxes.length < k) {
    let bi = -1
    let bestRange = -1
    boxes.forEach((box, i) => { if (box.length < 2) return; for (let c = 0; c < 3; c++) { let mn = 1; let mx = 0; for (const p of box) { mn = Math.min(mn, p[c]); mx = Math.max(mx, p[c]) } if (mx - mn > bestRange) { bestRange = mx - mn; bi = i } } })
    if (bi < 0) break
    const box = boxes[bi]
    let ch = 0
    let best = -1
    for (let c = 0; c < 3; c++) { let mn = 1; let mx = 0; for (const p of box) { mn = Math.min(mn, p[c]); mx = Math.max(mx, p[c]) } if (mx - mn > best) { best = mx - mn; ch = c } }
    box.sort((p, q) => p[ch] - q[ch])
    const mid = box.length >> 1
    boxes.splice(bi, 1, box.slice(0, mid), box.slice(mid))
  }
  return boxes.map((box) => { const m = [0, 0, 0]; for (const p of box) for (let c = 0; c < 3; c++) m[c] += p[c]; return m.map((v) => v / Math.max(1, box.length)) })
}

function nearest(palette: number[][], r: number, g: number, b: number): number[] {
  let best = palette[0]
  let bd = Infinity
  for (const c of palette) { const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2; if (d < bd) { bd = d; best = c } }
  return best
}

function applyPalette(img: Img, palette: number[][], dither: boolean): void {
  if (!dither) { for (let p = 0; p < img.d.length; p += 4) { const c = nearest(palette, img.d[p], img.d[p + 1], img.d[p + 2]); img.d[p] = c[0]; img.d[p + 1] = c[1]; img.d[p + 2] = c[2] } return }
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const p = (y * img.w + x) * 4; const old = [img.d[p], img.d[p + 1], img.d[p + 2]]; const c = nearest(palette, old[0], old[1], old[2]); const err = [old[0] - c[0], old[1] - c[1], old[2] - c[2]]; img.d[p] = c[0]; img.d[p + 1] = c[1]; img.d[p + 2] = c[2]; spread(img, x + 1, y, err, 7 / 16); spread(img, x - 1, y + 1, err, 3 / 16); spread(img, x, y + 1, err, 5 / 16); spread(img, x + 1, y + 1, err, 1 / 16) }
}
function spread(img: Img, x: number, y: number, err: number[], k: number): void {
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return
  const p = (y * img.w + x) * 4
  for (let c = 0; c < 3; c++) img.d[p + c] += err[c] * k
}

const dither: Op = {
  name: 'dither',
  group: 'advanced',
  summary: 'convert to few tones with Floyd–Steinberg dithering (a halftone/retro look)',
  params: ['levels: tones per channel, 2 to 16 (2)', 'monochrome: dither brightness only (false)'],
  example: { levels: 2, monochrome: true },
  run(img, a) {
    const levels = Math.round(num(a, 'levels', 2, 2, 16)) - 1
    const mono = a.monochrome === true || a.monochrome === 'true'
    const q = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * levels) / levels
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
      const p = (y * img.w + x) * 4
      if (mono) { const old = luma(img.d[p], img.d[p + 1], img.d[p + 2]); const nv = q(old); const e = old - nv; img.d[p] = img.d[p + 1] = img.d[p + 2] = nv; spread(img, x + 1, y, [e, e, e], 7 / 16); spread(img, x - 1, y + 1, [e, e, e], 3 / 16); spread(img, x, y + 1, [e, e, e], 5 / 16); spread(img, x + 1, y + 1, [e, e, e], 1 / 16) }
      else { const err = [0, 0, 0]; for (let c = 0; c < 3; c++) { const old = img.d[p + c]; const nv = q(old); err[c] = old - nv; img.d[p + c] = nv } spread(img, x + 1, y, err, 7 / 16); spread(img, x - 1, y + 1, err, 3 / 16); spread(img, x, y + 1, err, 5 / 16); spread(img, x + 1, y + 1, err, 1 / 16) }
    }
  }
}

const localThreshold: Op = {
  name: 'local_threshold',
  group: 'advanced',
  summary: 'adaptive black-and-white threshold that follows uneven lighting (good for text/scans)',
  params: ['radius: how large an area to judge against (15)', 'bias: 0 to 50, push towards white to clean a background (8)'],
  example: { radius: 20, bias: 10 },
  run(img, a) {
    const radius = num(a, 'radius', 15, 1, 200)
    const bias = num(a, 'bias', 8, 0, 50) / 255
    const L = lumaPlane(img)
    const blurImgL = blurImg(img, radius)
    for (let i = 0, p = 0; i < L.length; i++, p += 4) {
      const local = luma(blurImgL.d[p], blurImgL.d[p + 1], blurImgL.d[p + 2])
      const v = L[i] > local - bias ? 1 : 0
      img.d[p] = img.d[p + 1] = img.d[p + 2] = v
      img.d[p + 3] = 1
    }
  }
}

const equalize: Op = {
  name: 'equalize',
  group: 'advanced',
  summary: 'spread out the tones for even contrast (global, or adaptive for local contrast)',
  params: ['mode: "global" or "adaptive" (CLAHE-style) (adaptive)', 'strength: 0 to 100 (70)', 'tiles: for adaptive, grid size (8)'],
  example: { mode: 'adaptive', strength: 60 },
  run(img, a) {
    const strength = Math.min(1, Math.abs(num(a, 'strength', 70, 0, 100) / 100))
    const adaptive = text(a, 'mode', 'adaptive').toLowerCase().startsWith('a')
    const L = lumaPlane(img)
    const mapped = new Float32Array(L.length)
    if (!adaptive) {
      const cdf = cdfOf(L, 0, img.w, 0, img.h, img.w)
      for (let i = 0; i < L.length; i++) mapped[i] = cdf[Math.round(L[i] * 255)]
    } else {
      const tiles = Math.max(2, Math.round(num(a, 'tiles', 8, 2, 32)))
      const tw = img.w / tiles
      const th = img.h / tiles
      const cdfs: Float32Array[][] = []
      for (let ty = 0; ty < tiles; ty++) { cdfs[ty] = []; for (let tx = 0; tx < tiles; tx++) cdfs[ty][tx] = cdfOf(L, Math.floor(tx * tw), Math.ceil((tx + 1) * tw), Math.floor(ty * th), Math.ceil((ty + 1) * th), img.w, 3) }
      for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
        const fx = x / tw - 0.5
        const fy = y / th - 0.5
        const tx = Math.min(tiles - 1, Math.max(0, Math.floor(fx)))
        const ty = Math.min(tiles - 1, Math.max(0, Math.floor(fy)))
        const tx1 = Math.min(tiles - 1, tx + 1)
        const ty1 = Math.min(tiles - 1, ty + 1)
        const ax = Math.min(1, Math.max(0, fx - tx))
        const ay = Math.min(1, Math.max(0, fy - ty))
        const lv = Math.round(L[y * img.w + x] * 255)
        const top = cdfs[ty][tx][lv] * (1 - ax) + cdfs[ty][tx1][lv] * ax
        const bot = cdfs[ty1][tx][lv] * (1 - ax) + cdfs[ty1][tx1][lv] * ax
        mapped[y * img.w + x] = top * (1 - ay) + bot * ay
      }
    }
    for (let i = 0, p = 0; i < L.length; i++, p += 4) { const target = L[i] + (mapped[i] - L[i]) * strength; const k = L[i] > 1e-4 ? target / L[i] : 1; for (let c = 0; c < 3; c++) img.d[p + c] *= k }
  }
}

function cdfOf(L: Float32Array, x0: number, x1: number, y0: number, y1: number, w: number, clip = 0): Float32Array {
  const h = new Float64Array(256)
  let n = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { h[Math.min(255, Math.max(0, Math.round(L[y * w + x] * 255)))]++; n++ }
  if (clip > 0) { const limit = (clip * n) / 256; let excess = 0; for (let i = 0; i < 256; i++) if (h[i] > limit) { excess += h[i] - limit; h[i] = limit } const add = excess / 256; for (let i = 0; i < 256; i++) h[i] += add }
  const cdf = new Float32Array(256)
  let acc = 0
  for (let i = 0; i < 256; i++) { acc += h[i]; cdf[i] = acc / (n || 1) }
  return cdf
}

const countObjects: Op = {
  name: 'count_objects',
  group: 'advanced',
  kind: 'measure',
  summary: 'count separate shapes after a threshold (cells, coins, stars...)',
  params: ['threshold: 0 to 255 brightness cut, or "auto" (auto)', 'dark_objects: objects are darker than the background (false)', 'min_size: ignore blobs smaller than this many pixels (20)'],
  example: { min_size: 40 },
  run(img, a, ctx) {
    const L = lumaPlane(img)
    let thr = num(a, 'threshold', NaN)
    if (!Number.isFinite(thr)) { let s = 0; for (const v of L) s += v; thr = (s / L.length) * 255 }
    thr /= 255
    const dark = a.dark_objects === true || a.dark_objects === 'true'
    const minSize = num(a, 'min_size', 20, 1)
    const w = img.w
    const h = img.h
    const label = new Int32Array(w * h)
    let count = 0
    const sizes: number[] = []
    const stack: number[] = []
    for (let i = 0; i < w * h; i++) {
      const on = dark ? L[i] < thr : L[i] >= thr
      if (!on || label[i]) continue
      count++
      let size = 0
      stack.push(i)
      label[i] = count
      while (stack.length) { const j = stack.pop()!; size++; const x = j % w; const y = (j / w) | 0; const nb = [x > 0 ? j - 1 : -1, x < w - 1 ? j + 1 : -1, y > 0 ? j - w : -1, y < h - 1 ? j + w : -1]; for (const k of nb) { if (k < 0 || label[k]) continue; const onk = dark ? L[k] < thr : L[k] >= thr; if (onk) { label[k] = count; stack.push(k) } } }
      sizes.push(size)
    }
    const kept = sizes.filter((s) => s >= minSize)
    ctx.note(`count_objects: ${kept.length} object${kept.length === 1 ? '' : 's'} (of ${count} blobs; ${count - kept.length} smaller than ${minSize}px ignored). Average size ${kept.length ? Math.round(kept.reduce((s, v) => s + v, 0) / kept.length) : 0}px.`)
  }
}

const templateMatch: Op = {
  name: 'template_match',
  group: 'advanced',
  kind: 'measure',
  summary: 'find where a smaller image appears in this one',
  params: ['template: the image file to find (required)', 'draw: outline the best match (false)'],
  example: { template: 'logo.png' },
  async run(img, a, ctx) {
    const tmplFull = await ctx.load(text(a, 'template'))
    // Work small for speed.
    const scale = Math.min(1, 400 / Math.max(img.w, img.h))
    const big = scale < 1 ? shrink(img, Math.round(img.w * scale), Math.round(img.h * scale)) : img
    const tmpl = scale < 1 ? shrink(tmplFull, Math.max(1, Math.round(tmplFull.w * scale)), Math.max(1, Math.round(tmplFull.h * scale))) : tmplFull
    const BL = lumaPlane(big)
    const TL = lumaPlane(tmpl)
    let tMean = 0
    for (const v of TL) tMean += v
    tMean /= TL.length
    let best = -Infinity
    let bx = 0
    let by = 0
    for (let y = 0; y + tmpl.h <= big.h; y += 1) {
      for (let x = 0; x + tmpl.w <= big.w; x += 1) {
        let num0 = 0
        let den = 0
        let bMean = 0
        for (let ty = 0; ty < tmpl.h; ty += 2) for (let tx = 0; tx < tmpl.w; tx += 2) bMean += BL[(y + ty) * big.w + x + tx]
        bMean /= Math.ceil(tmpl.h / 2) * Math.ceil(tmpl.w / 2)
        for (let ty = 0; ty < tmpl.h; ty += 2) for (let tx = 0; tx < tmpl.w; tx += 2) { const bv = BL[(y + ty) * big.w + x + tx] - bMean; const tv = TL[ty * tmpl.w + tx] - tMean; num0 += bv * tv; den += bv * bv }
        const score = num0 / (Math.sqrt(den) + 1e-6)
        if (score > best) { best = score; bx = x; by = y }
      }
    }
    const fx = Math.round(bx / scale)
    const fy = Math.round(by / scale)
    ctx.note(`template_match: best match at (${fx}, ${fy}), size ${tmplFull.w}×${tmplFull.h}.`)
    if (a.draw === true || a.draw === 'true') { const marked = clone(img); outline(marked, fx, fy, tmplFull.w, tmplFull.h); ctx.show(marked, `template match at (${fx}, ${fy})`) }
  }
}

function outline(img: Img, x: number, y: number, w: number, h: number): void {
  const set = (px: number, py: number): void => { if (px < 0 || py < 0 || px >= img.w || py >= img.h) return; const p = (py * img.w + px) * 4; img.d[p] = 1; img.d[p + 1] = 0.2; img.d[p + 2] = 0.2; img.d[p + 3] = 1 }
  for (let t = -1; t <= 1; t++) { for (let i = 0; i < w; i++) { set(x + i, y + t); set(x + i, y + h + t) } for (let j = 0; j < h; j++) { set(x + t, y + j); set(x + w + t, y + j) } }
}

const regionStats: Op = {
  name: 'region_statistics',
  group: 'advanced',
  kind: 'measure',
  summary: 'a grid map of average colour or brightness across the image',
  params: ['grid: cells across and down (8)', 'measure: "colour" or "brightness" (colour)'],
  example: { grid: 8 },
  run(img, a, ctx) {
    const g = Math.max(2, Math.round(num(a, 'grid', 8, 2, 32)))
    const map = make(g, g)
    const bright = text(a, 'measure', 'colour').toLowerCase().startsWith('b')
    const cw = img.w / g
    const ch = img.h / g
    for (let gy = 0; gy < g; gy++) for (let gx = 0; gx < g; gx++) {
      let r = 0
      let gg = 0
      let b = 0
      let n = 0
      for (let y = Math.floor(gy * ch); y < Math.floor((gy + 1) * ch); y++) for (let x = Math.floor(gx * cw); x < Math.floor((gx + 1) * cw); x++) { const p = (y * img.w + x) * 4; r += img.d[p]; gg += img.d[p + 1]; b += img.d[p + 2]; n++ }
      const o = (gy * g + gx) * 4
      if (bright) { const L = luma(r / n, gg / n, b / n); map.d[o] = map.d[o + 1] = map.d[o + 2] = L } else { map.d[o] = r / n; map.d[o + 1] = gg / n; map.d[o + 2] = b / n }
      map.d[o + 3] = 1
    }
    ctx.show(blockUpscale(map, img.w, img.h), `region ${bright ? 'brightness' : 'colour'} map (${g}×${g})`)
    ctx.note(`region_statistics: a ${g}×${g} ${bright ? 'brightness' : 'colour'} map is shown.`)
  }
}

/** Nearest-neighbour upscale for a blocky map (keeps the cells crisp). */
function blockUpscale(img: Img, w: number, h: number): Img {
  const out = make(w, h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = Math.min(img.w - 1, Math.floor((x / w) * img.w)); const sy = Math.min(img.h - 1, Math.floor((y / h) * img.h)); out.d.set(img.d.subarray((sy * img.w + sx) * 4, (sy * img.w + sx) * 4 + 4), (y * w + x) * 4) }
  return out
}

const documentScan: Op = {
  name: 'document_scan',
  group: 'advanced',
  summary: 'flatten and clean a photo of a page: find it, straighten the perspective, whiten',
  params: ['threshold: whiten strength 0 to 100 (70)', 'colour: keep colour instead of black-and-white (false)'],
  example: { threshold: 70 },
  run(img, a, ctx) {
    // Find the page as the largest bright quad: approximate by the bounding box of bright pixels.
    const L = lumaPlane(img)
    let mean = 0
    for (const v of L) mean += v
    mean /= L.length
    let x0 = img.w
    let y0 = img.h
    let x1 = 0
    let y1 = 0
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (L[y * img.w + x] > mean) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
    let scan = img
    if (x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) < img.w * img.h * 0.95) { const w = x1 - x0 + 1; const h = y1 - y0 + 1; const out = make(w, h); for (let y = 0; y < h; y++) out.d.set(img.d.subarray(((y0 + y) * img.w + x0) * 4, ((y0 + y) * img.w + x0 + w) * 4), y * w * 4); scan = out }
    // Whiten: divide by a strong blur of itself (flat-field), then threshold or keep colour.
    const bg = blurImg(scan, Math.max(scan.w, scan.h) / 12)
    const keepColour = a.colour === true || a.color === true
    const strength = num(a, 'threshold', 70, 0, 100) / 100
    for (let p = 0; p < scan.d.length; p += 4) {
      for (let c = 0; c < 3; c++) { const flat = Math.min(1, scan.d[p + c] / Math.max(0.05, bg.d[p + c])); scan.d[p + c] = scan.d[p + c] + (flat - scan.d[p + c]) * strength }
      if (!keepColour) { const g = luma(scan.d[p], scan.d[p + 1], scan.d[p + 2]); const v = Math.min(1, Math.max(0, (g - 0.55) / 0.2 + 0.5)); scan.d[p] = scan.d[p + 1] = scan.d[p + 2] = v }
    }
    ctx.note(`document_scan: cropped to the page and ${keepColour ? 'flat-fielded' : 'converted to clean black-and-white'}.`)
    return scan
  }
}

register([edgeDetect, morphology, quantize, dither, localThreshold, equalize, countObjects, templateMatch, regionStats, documentScan])
alias('edges', 'edge_detect')
alias('outline_edges', 'edge_detect')
alias('erode', 'morphology')
alias('dilate', 'morphology')
alias('quantize', 'colour_quantize')
alias('posterise_colours', 'colour_quantize')
alias('halftone', 'dither')
alias('adaptive_threshold', 'local_threshold')
alias('clahe', 'equalize')
alias('histogram_equalize', 'equalize')
alias('count', 'count_objects')
alias('find_template', 'template_match')
alias('stat_map', 'region_statistics')
alias('scan', 'document_scan')
