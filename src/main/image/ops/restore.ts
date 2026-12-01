/**
 * Repair and enhance: a one-call old-photo restore, deblur, descreen, frequency separation, dodge
 * and burn, relight, shadow removal, detail enhancement, superpixel segmentation, seamless clone and
 * content-aware fill. Most change the active layer in place; frequency_separation builds two layers.
 */

import { type Img, clone, luma, lumaPlane, make, parseColor, rgbToLab, toLin, toSrgb } from '../pixels'
import { type Args, OpError, amount, num, point, region, text } from '../args'
import { type Layer, type Op, register, alias } from '../catalogue'
import { blurImg, guidedSmooth } from './common'

const restorePhoto: Op = {
  name: 'restore_photo',
  group: 'advanced',
  summary: 'one-call clean-up of an old or damaged photo: denoise, despeckle, balance, contrast, sharpen',
  params: ['strength: 0 to 100 (70)', 'colour: fix a colour cast too (true)', 'sharpen: final sharpening 0 to 100 (40)'],
  example: { strength: 70 },
  async run(img, a, ctx) {
    const s = Math.min(1, num(a, 'strength', 70, 0, 100) / 100)
    const steps: unknown[] = [
      { op: 'denoise', strength: Math.round(40 + s * 40), radius: 3 },
      { op: 'dust_scratches', radius: 2, threshold: Math.round(28 - s * 12) }
    ]
    if (a.colour == null || a.colour === true || a.colour === 'true') steps.push({ op: 'auto_white_balance', strength: Math.round(s * 90) })
    steps.push({ op: 'auto_levels', clip: 0.3 }, { op: 'brightness_contrast', contrast: Math.round(s * 12) })
    const sharp = num(a, 'sharpen', 40, 0, 100)
    if (sharp > 0) steps.push({ op: 'sharpen', amount: sharp, radius: 1.2 })
    const out = await ctx.runSteps(clone(img), steps)
    img.d.set(out.d)
    ctx.note('restore_photo: denoised, despeckled, balanced, levelled and sharpened.')
  }
}

const deblur: Op = {
  name: 'deblur',
  group: 'advanced',
  summary: 'recover detail from a slightly soft or out-of-focus image',
  params: ['amount: 0 to 100 (60)', 'radius: the blur\'s size in pixels (2)', ...[]],
  example: { amount: 60, radius: 2 },
  run(img, a) {
    const amt = Math.min(3, num(a, 'amount', 60, 0, 300) / 100) * 1.5
    const radius = num(a, 'radius', 2, 0.5, 30)
    // A couple of unsharp passes at the blur's scale approximate a sharpening deconvolution.
    for (let pass = 0; pass < 2; pass++) {
      const b = blurImg(img, radius)
      for (let p = 0; p < img.d.length; p += 4) for (let c = 0; c < 3; c++) img.d[p + c] += amt * (img.d[p + c] - b.d[p + c])
    }
  }
}

const descreen: Op = {
  name: 'descreen',
  group: 'advanced',
  summary: 'remove halftone dots or moiré from a scanned print',
  params: ['strength: 0 to 100 (60)', 'detail: keep fine detail, 0 to 100 (40)', ...[]],
  example: { strength: 60 },
  run(img, a) {
    const strength = Math.min(1, num(a, 'strength', 60, 0, 100) / 100)
    const detail = num(a, 'detail', 40, 0, 100) / 100
    const radius = 1 + strength * 2
    const smooth = guidedSmooth(img, radius, 0.08)
    const L = lumaPlane(img)
    const lowImg = blurImg(img, radius)
    for (let i = 0, p = 0; i < L.length; i++, p += 4) { const hi = (L[i] - luma(lowImg.d[p], lowImg.d[p + 1], lowImg.d[p + 2])) * detail; for (let c = 0; c < 3; c++) img.d[p + c] = smooth.d[p + c] + hi }
  }
}

const frequencySeparation: Op = {
  name: 'frequency_separation',
  group: 'layers',
  summary: 'split into a soft "colour/tone" layer and a "texture" layer, to retouch each on its own',
  params: ['radius: the dividing scale in pixels; larger keeps more as texture (6)'],
  example: { radius: 6 },
  run(_img, a, ctx) {
    const d = ctx.doc
    const base = clone(ctx.composite())
    const radius = num(a, 'radius', 6, 1, 200)
    const low = blurImg(base, radius)
    const high = make(base.w, base.h)
    for (let p = 0; p < base.d.length; p += 4) { for (let c = 0; c < 3; c++) high.d[p + c] = (base.d[p + c] - low.d[p + c] + 1) / 2; high.d[p + 3] = 1 }
    const layers: Layer[] = [
      { name: 'low (colour & tone)', img: low, x: 0, y: 0, opacity: 1, blend: 'normal', visible: true },
      { name: 'high (texture)', img: high, x: 0, y: 0, opacity: 1, blend: 'linear_light', visible: true }
    ]
    d.layers = layers
    d.active = 0
    d.masks.clear()
    ctx.note('frequency_separation: "low" holds colour and tone, "high" holds texture. Select_layer "low" to smooth tone, "high" to fix texture.')
  }
}

const dodgeBurn: Op = {
  name: 'dodge_burn',
  group: 'advanced',
  summary: 'lighten (dodge) or darken (burn) an area, sparing the very bright and dark tones',
  params: [
    'mode: "dodge" (lighten) or "burn" (darken) (dodge)',
    'strength: 0 to 100 (30)',
    'range: "midtones", "shadows" or "highlights" (midtones)',
    'region or mask: where to work (required)',
    'feather: soft edge in pixels'
  ],
  example: { mode: 'dodge', region: 'D4', strength: 25 },
  run(img, a, ctx) {
    const burn = text(a, 'mode', 'dodge').toLowerCase().startsWith('b')
    const strength = Math.min(1, Math.abs(amount(a, 'strength', 0.3))) * (burn ? -1 : 1)
    const range = text(a, 'range', 'midtones').toLowerCase()
    const maskName = a.mask != null ? text(a, 'mask') : null
    const mask = maskName ? ctx.mask(maskName) : null
    const r = !mask ? region(a.region, img, null) : null
    if (!mask && (!r || !r.w)) throw new OpError('dodge_burn needs region or mask')
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
      const i = y * img.w + x
      let k = 1
      if (mask) k = mask[i]
      else if (!(x >= r!.x && x < r!.x + r!.w && y >= r!.y && y < r!.y + r!.h)) continue
      if (k <= 0) continue
      const p = i * 4
      const L = Math.min(1, Math.max(0, luma(img.d[p], img.d[p + 1], img.d[p + 2])))
      let w = 1
      if (range.startsWith('shad')) w = 1 - L
      else if (range.startsWith('high')) w = L
      else w = 1 - Math.abs(L - 0.5) * 2
      const f = 1 + strength * 0.6 * w * k
      for (let c = 0; c < 3; c++) img.d[p + c] *= f
    }
  }
}

const relight: Op = {
  name: 'relight',
  group: 'advanced',
  summary: 'add a light: a soft spotlight at a point, or a directional gradient',
  params: [
    'type: "spot" (a pool of light) or "directional" (a gradient across) (spot)',
    'at: the light\'s centre for spot (centre)',
    'radius: spot size in pixels (a third of the image)',
    'intensity: -100 (darken) to 100 (brighten) (40)',
    'colour: the light\'s tint ("#ffffff")',
    'angle: for directional, degrees (90)'
  ],
  example: { type: 'spot', at: 'C3', intensity: 35 },
  run(img, a) {
    const type = text(a, 'type', 'spot').toLowerCase()
    const intensity = amount(a, 'intensity', 0.4)
    const col = parseColor(a.colour ?? a.color, [1, 1, 1, 1])
    if (type.startsWith('dir')) {
      const ang = (num(a, 'angle', 90) * Math.PI) / 180
      const dx = Math.cos(ang)
      const dy = Math.sin(ang)
      for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const t = ((x / img.w) * dx + (y / img.h) * dy) * 0.5 + 0.5; light(img, (y * img.w + x) * 4, intensity * (t - 0.5) * 2, col) }
    } else {
      const c = point(a.at, img) ?? [img.w / 2, img.h / 2]
      const radius = num(a, 'radius', Math.max(img.w, img.h) / 3, 1)
      for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) { const d = Math.hypot(x - c[0], y - c[1]) / radius; const f = Math.max(0, 1 - d * d); light(img, (y * img.w + x) * 4, intensity * f, col) }
    }
  }
}

function light(img: Img, p: number, k: number, col: number[]): void {
  if (k === 0) return
  for (let c = 0; c < 3; c++) { const lin = toLin(img.d[p + c]); img.d[p + c] = toSrgb(k >= 0 ? lin + (1 - lin) * k * col[c] : lin * (1 + k)) }
}

const shadowRemoval: Op = {
  name: 'shadow_removal',
  group: 'advanced',
  summary: 'strongly lift deep shadows while keeping the highlights, bringing back hidden detail',
  params: ['strength: 0 to 100 (70)', 'radius: how local the lift is, in pixels (2% of the long side)', ...[]],
  example: { strength: 70 },
  run(img, a) {
    const strength = Math.min(1.5, num(a, 'strength', 70, 0, 100) / 100 * 1.4)
    const L = lumaPlane(img)
    const radius = num(a, 'radius', Math.max(img.w, img.h) * 0.02, 0.5)
    const base = blurImg(img, radius)
    for (let i = 0, p = 0; i < L.length; i++, p += 4) {
      const b = Math.min(1, Math.max(0, luma(base.d[p], base.d[p + 1], base.d[p + 2])))
      const lift = strength * Math.pow(1 - b, 2.2)
      if (lift <= 0) continue
      const cur = L[i]
      const target = cur + lift * (1 - cur) * 0.6
      const k = cur > 1e-4 ? target / cur : 1
      for (let c = 0; c < 3; c++) img.d[p + c] *= k
    }
  }
}

const detailEnhance: Op = {
  name: 'detail_enhance',
  group: 'advanced',
  summary: 'bring out structure and texture with local contrast, without halos',
  params: ['strength: 0 to 100 (50)', 'radius: detail scale in pixels (8)', ...[]],
  example: { strength: 50 },
  run(img, a) {
    const strength = Math.min(2, num(a, 'strength', 50, 0, 100) / 100 * 1.5)
    const radius = num(a, 'radius', 8, 1, 200)
    const base = guidedSmooth(img, radius, 0.06)
    for (let p = 0; p < img.d.length; p += 4) for (let c = 0; c < 3; c++) img.d[p + c] = base.d[p + c] + (img.d[p + c] - base.d[p + c]) * (1 + strength)
  }
}

const superpixel: Op = {
  name: 'superpixel',
  group: 'advanced',
  summary: 'simplify into flat regions of similar colour (a segmented, posterized look)',
  params: ['count: roughly how many regions (400)', 'smooth: 0 to 100, how strongly to flatten (100)'],
  example: { count: 300 },
  run(img, a, ctx) {
    const count = Math.round(num(a, 'count', 400, 8, 20000))
    const smooth = Math.min(1, num(a, 'smooth', 100, 0, 100) / 100)
    const w = img.w
    const h = img.h
    const S = Math.max(4, Math.round(Math.sqrt((w * h) / count)))
    // SLIC-lite: cluster centres on a grid, a few assignment/update rounds in Lab+xy.
    type C = { l: number; a: number; b: number; x: number; y: number }
    const centres: C[] = []
    const lab = [0, 0, 0]
    for (let cy = S / 2; cy < h; cy += S) for (let cx = S / 2; cx < w; cx += S) { const p = ((cy | 0) * w + (cx | 0)) * 4; rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab); centres.push({ l: lab[0], a: lab[1], b: lab[2], x: cx, y: cy }) }
    const owner = new Int32Array(w * h).fill(-1)
    const m = 10
    for (let round = 0; round < 6; round++) {
      const dist = new Float32Array(w * h).fill(Infinity)
      centres.forEach((c, ci) => {
        for (let y = Math.max(0, (c.y - S) | 0); y < Math.min(h, c.y + S); y++) for (let x = Math.max(0, (c.x - S) | 0); x < Math.min(w, c.x + S); x++) {
          const p = (y * w + x) * 4
          rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
          const dc = (lab[0] - c.l) ** 2 + (lab[1] - c.a) ** 2 + (lab[2] - c.b) ** 2
          const ds = ((x - c.x) ** 2 + (y - c.y) ** 2) * (m * m) / (S * S)
          const D = dc + ds
          if (D < dist[y * w + x]) { dist[y * w + x] = D; owner[y * w + x] = ci }
        }
      })
      const acc = centres.map(() => ({ l: 0, a: 0, b: 0, x: 0, y: 0, n: 0 }))
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = owner[y * w + x]; if (o < 0) continue; const p = (y * w + x) * 4; rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab); const g = acc[o]; g.l += lab[0]; g.a += lab[1]; g.b += lab[2]; g.x += x; g.y += y; g.n++ }
      acc.forEach((g, i) => { if (g.n) centres[i] = { l: g.l / g.n, a: g.a / g.n, b: g.b / g.n, x: g.x / g.n, y: g.y / g.n } })
    }
    // Flatten each region to its mean colour.
    const sum = centres.map(() => [0, 0, 0, 0, 0])
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = owner[y * w + x]; if (o < 0) continue; const p = (y * w + x) * 4; sum[o][0] += img.d[p]; sum[o][1] += img.d[p + 1]; sum[o][2] += img.d[p + 2]; sum[o][4]++ }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = owner[y * w + x]; if (o < 0 || !sum[o][4]) continue; const p = (y * w + x) * 4; for (let c = 0; c < 3; c++) img.d[p + c] += (sum[o][c] / sum[o][4] - img.d[p + c]) * smooth }
    ctx.note(`superpixel: ${centres.length} regions.`)
  }
}

const seamlessClone: Op = {
  name: 'seamless_clone',
  group: 'advanced',
  summary: 'paste part of another image so its colour and lighting match (gradient-domain blend)',
  params: ['source: the image file to take from (required)', 'at: where to place its centre on this image (centre)', 'source_region: the part of the source to use (the whole source)'],
  example: { source: 'patch.png', at: [200, 150] },
  async run(img, a, ctx) {
    const source = await ctx.load(text(a, 'source'))
    const sr = region(a.source_region, source, { x: 0, y: 0, w: source.w, h: source.h })!
    const at = point(a.at, img) ?? [img.w / 2, img.h / 2]
    const ox = Math.round(at[0] - sr.w / 2)
    const oy = Math.round(at[1] - sr.h / 2)
    // Solve, per channel, a membrane whose gradients match the source inside, pinned to the
    // destination at the border (Poisson cloning), by Jacobi iterations.
    const w = sr.w
    const h = sr.h
    for (let c = 0; c < 3; c++) {
      const f = new Float64Array(w * h)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const dx2 = ox + x; const dy2 = oy + y; f[y * w + x] = dx2 >= 0 && dy2 >= 0 && dx2 < img.w && dy2 < img.h ? toLin(img.d[(dy2 * img.w + dx2) * 4 + c]) : 0 }
      const sg = (x: number, y: number): number => toLin(source.d[((sr.y + Math.min(h - 1, Math.max(0, y))) * source.w + sr.x + Math.min(w - 1, Math.max(0, x))) * 4 + c])
      for (let it = 0; it < 60; it++) {
        for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
          const lap = 4 * sg(x, y) - sg(x - 1, y) - sg(x + 1, y) - sg(x, y - 1) - sg(x, y + 1)
          f[y * w + x] = (f[(y - 1) * w + x] + f[(y + 1) * w + x] + f[y * w + x - 1] + f[y * w + x + 1] + lap) / 4
        }
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const dx2 = ox + x; const dy2 = oy + y; if (dx2 < 0 || dy2 < 0 || dx2 >= img.w || dy2 >= img.h) continue; img.d[(dy2 * img.w + dx2) * 4 + c] = toSrgb(Math.min(1, Math.max(0, f[y * w + x]))) }
    }
    ctx.note(`seamless_clone: blended a ${w}×${h} patch in at (${at[0]}, ${at[1]}).`)
  }
}

const contentAwareFill: Op = {
  name: 'content_aware_fill',
  group: 'advanced',
  summary: 'remove something by filling the area with surrounding texture',
  params: ['region or mask: the area to fill (required)', 'feather: blend edge in pixels (2)'],
  example: { region: 'D4:E5' },
  run(img, a, ctx) {
    const mask = a.mask != null ? ctx.mask(text(a, 'mask')) : null
    const r = !mask ? region(a.region, img, null) : null
    if (!mask && (!r || !r.w)) throw new OpError('content_aware_fill needs region or mask')
    const inside = (x: number, y: number): boolean => (mask ? mask[y * img.w + x] > 0.5 : x >= r!.x && x < r!.x + r!.w && y >= r!.y && y < r!.y + r!.h)
    const work = clone(img)
    // Seed the hole with a mirror of nearby content, then diffuse to smooth it.
    const bx = mask ? 0 : r!.x
    const by = mask ? 0 : r!.y
    const bw = mask ? img.w : r!.w
    const bh = mask ? img.h : r!.h
    for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) {
      if (!inside(x, y)) continue
      // Nearest outside pixel in a ring, as a seed.
      let found = false
      for (let r2 = 1; r2 < 40 && !found; r2++) for (const [dx, dy] of [[r2, 0], [-r2, 0], [0, r2], [0, -r2], [r2, r2], [-r2, -r2]]) { const sx = x + dx; const sy = y + dy; if (sx >= 0 && sy >= 0 && sx < img.w && sy < img.h && !inside(sx, sy)) { work.d.set(img.d.subarray((sy * img.w + sx) * 4, (sy * img.w + sx) * 4 + 4), (y * img.w + x) * 4); found = true; break } }
    }
    for (let it = 0; it < Math.min(300, Math.max(bw, bh) * 2); it++) for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) { if (!inside(x, y)) continue; const o = (y * img.w + x) * 4; for (let c = 0; c < 4; c++) work.d[o + c] = (work.d[(y * img.w + Math.max(0, x - 1)) * 4 + c] + work.d[(y * img.w + Math.min(img.w - 1, x + 1)) * 4 + c] + work.d[(Math.max(0, y - 1) * img.w + x) * 4 + c] + work.d[(Math.min(img.h - 1, y + 1) * img.w + x) * 4 + c]) / 4 }
    for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) if (inside(x, y)) { const o = (y * img.w + x) * 4; img.d[o] = work.d[o]; img.d[o + 1] = work.d[o + 1]; img.d[o + 2] = work.d[o + 2]; img.d[o + 3] = work.d[o + 3] }
    ctx.note('content_aware_fill: filled from the surroundings. For strong texture, seamless_clone from a matching area can look better.')
  }
}

register([restorePhoto, deblur, descreen, frequencySeparation, dodgeBurn, relight, shadowRemoval, detailEnhance, superpixel, seamlessClone, contentAwareFill])
alias('restore', 'restore_photo')
alias('old_photo', 'restore_photo')
alias('sharpen_deconvolve', 'deblur')
alias('remove_moire', 'descreen')
alias('freq_sep', 'frequency_separation')
alias('dodge', 'dodge_burn')
alias('burn', 'dodge_burn')
alias('lighting', 'relight')
alias('lift_shadows', 'shadow_removal')
alias('clarity_local', 'detail_enhance')
alias('structure', 'detail_enhance')
alias('segment', 'superpixel')
alias('poisson_clone', 'seamless_clone')
alias('inpaint', 'content_aware_fill')
alias('remove_object', 'content_aware_fill')
