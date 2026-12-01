/**
 * Effects: vignette, film grain, glow/bloom, tilt-shift, pixelate/mosaic, drop shadow. All change
 * the active layer's pixels in place at the same size.
 */

import { type Img, clone, luma, make, parseColor, toLin, toSrgb } from '../pixels'
import { type Args, amount, num, region, text } from '../args'
import { COMMON_PARAMS, type Op, register, alias } from '../catalogue'
import { blurImg } from './common'

const vignette: Op = {
  name: 'vignette',
  group: 'retouch',
  summary: 'darken (or lighten) towards the corners',
  params: [
    'amount: -100 (dark corners) to 100 (bright corners) (-40)',
    'midpoint: 0 to 100, how far out the effect starts (50)',
    'roundness: 0 (matches the frame) to 100 (a circle) (50)',
    'feather: 0 to 100, softness of the transition (60)',
    ...COMMON_PARAMS
  ],
  example: { amount: -45 },
  run(img, a) {
    const amt = amount(a, 'amount', -0.4)
    const mid = num(a, 'midpoint', 50, 0, 100) / 100
    const round = num(a, 'roundness', 50, 0, 100) / 100
    const feather = Math.max(0.01, num(a, 'feather', 60, 0, 100) / 100)
    const cx = img.w / 2
    const cy = img.h / 2
    const ar = img.w / img.h
    // Blend the frame's own aspect with a circle, by roundness.
    const nx = (1 - round) + round / Math.max(ar, 1)
    const ny = (1 - round) + round * Math.min(ar, 1)
    const maxR = Math.hypot(cx * nx, cy * ny)
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const d = Math.hypot((x - cx) * nx, (y - cy) * ny) / maxR
        const t = Math.min(1, Math.max(0, (d - mid) / feather))
        const s = t * t * (3 - 2 * t)
        if (s <= 0) continue
        const p = (y * img.w + x) * 4
        const k = 1 + amt * s
        for (let c = 0; c < 3; c++) img.d[p + c] *= k
      }
    }
  }
}

const filmGrain: Op = {
  name: 'film_grain',
  group: 'retouch',
  summary: 'add film-like grain',
  params: [
    'amount: 0 to 100 (30)',
    'size: grain size in pixels (1)',
    'monochrome: one grain for all channels, like real film (true)',
    'shadows: 0 to 100, how much more the grain shows in shadows (60)',
    ...COMMON_PARAMS
  ],
  example: { amount: 25, size: 1.5 },
  run(img, a, ctx) {
    const amt = Math.min(1, Math.abs(amount(a, 'amount', 0.3))) * 0.25
    if (amt <= 0) return
    const size = num(a, 'size', 1, 0.5, 20)
    const mono = a.monochrome == null ? true : a.monochrome === true || a.monochrome === 'true'
    const shadowBias = num(a, 'shadows', 60, 0, 100) / 100
    const rnd = ctx.random()
    // Grain at a coarser grid when size > 1, then it lands on whole pixels.
    const gw = Math.max(1, Math.ceil(img.w / size))
    const gh = Math.max(1, Math.ceil(img.h / size))
    const noise = new Float32Array(gw * gh * (mono ? 1 : 3))
    for (let i = 0; i < noise.length; i++) noise[i] = (rnd() + rnd() + rnd() - 1.5) // ~gaussian
    for (let y = 0; y < img.h; y++) {
      const gy = Math.min(gh - 1, Math.floor(y / size))
      for (let x = 0; x < img.w; x++) {
        const gx = Math.min(gw - 1, Math.floor(x / size))
        const p = (y * img.w + x) * 4
        const L = luma(img.d[p], img.d[p + 1], img.d[p + 2])
        const vis = 1 - shadowBias * L
        for (let c = 0; c < 3; c++) {
          const n = mono ? noise[gy * gw + gx] : noise[(gy * gw + gx) * 3 + c]
          img.d[p + c] += n * amt * vis
        }
      }
    }
  }
}

const glow: Op = {
  name: 'glow',
  group: 'retouch',
  summary: 'soft glow / bloom from the bright areas',
  params: [
    'amount: 0 to 100 (50)',
    'radius: spread in pixels (12)',
    'threshold: 0 to 100; only areas brighter than this glow (60)',
    ...COMMON_PARAMS
  ],
  example: { amount: 50, radius: 16 },
  run(img, a) {
    const amt = Math.min(2, Math.abs(amount(a, 'amount', 0.5)))
    if (amt <= 0) return
    const radius = num(a, 'radius', 12, 1, 400)
    const thr = num(a, 'threshold', 60, 0, 100) / 100
    // Isolate the highlights, blur them, screen back.
    const bright = make(img.w, img.h)
    for (let p = 0; p < img.d.length; p += 4) {
      const L = luma(img.d[p], img.d[p + 1], img.d[p + 2])
      const k = L > thr ? (L - thr) / (1 - thr) : 0
      for (let c = 0; c < 3; c++) bright.d[p + c] = img.d[p + c] * k
      bright.d[p + 3] = 1
    }
    const b = blurImg(bright, radius)
    for (let p = 0; p < img.d.length; p += 4) {
      for (let c = 0; c < 3; c++) {
        const s = b.d[p + c] * amt
        img.d[p + c] = 1 - (1 - Math.min(1, Math.max(0, img.d[p + c]))) * (1 - Math.min(1, s))
      }
    }
  }
}

const tiltShift: Op = {
  name: 'tilt_shift',
  group: 'retouch',
  summary: 'keep a band (or spot) sharp and blur the rest, for a miniature look',
  params: [
    'radius: blur strength in pixels (12)',
    'shape: "band" (a horizontal strip) or "radial" (a circle) (band)',
    'focus: for a band, 0 to 100 down the image (50); for radial, the centre point',
    'width: for a band, how tall the sharp strip is, 0 to 100 (30)',
    'transition: softness of the sharp-to-blurred edge, 0 to 100 (20)'
  ],
  example: { radius: 14, focus: 55, width: 25 },
  run(img, a) {
    const radius = num(a, 'radius', 12, 1, 400)
    const shape = text(a, 'shape', 'band').toLowerCase()
    const blurred = blurImg(img, radius)
    const src = clone(img)
    const trans = Math.max(0.01, num(a, 'transition', 20, 0, 100) / 100)
    if (shape.startsWith('rad')) {
      const pt = region(a.focus, img, null)
      const cx = pt ? pt.x + pt.w / 2 : img.w / 2
      const cy = pt ? pt.y + pt.h / 2 : img.h / 2
      const inner = (num(a, 'width', 30, 0, 100) / 100) * Math.max(img.w, img.h) * 0.5
      const maxR = Math.hypot(img.w, img.h) / 2
      for (let y = 0; y < img.h; y++) {
        for (let x = 0; x < img.w; x++) {
          const d = Math.hypot(x - cx, y - cy)
          const k = Math.min(1, Math.max(0, (d - inner) / (trans * maxR)))
          mixPixel(img, src, blurred, (y * img.w + x) * 4, k)
        }
      }
    } else {
      const focus = (num(a, 'focus', 50, 0, 100) / 100) * img.h
      const half = (num(a, 'width', 30, 0, 100) / 100) * img.h * 0.5
      const band = trans * img.h
      for (let y = 0; y < img.h; y++) {
        const d = Math.abs(y - focus) - half
        const k = d <= 0 ? 0 : Math.min(1, d / Math.max(1, band))
        for (let x = 0; x < img.w; x++) mixPixel(img, src, blurred, (y * img.w + x) * 4, k)
      }
    }
  }
}

function mixPixel(dst: Img, sharp: Img, blurred: Img, p: number, k: number): void {
  for (let c = 0; c < 4; c++) dst.d[p + c] = sharp.d[p + c] + (blurred.d[p + c] - sharp.d[p + c]) * k
}

const pixelate: Op = {
  name: 'pixelate',
  group: 'retouch',
  summary: 'blocky mosaic (also for hiding a face or a plate)',
  params: ['size: block size in pixels (16)', 'shape: "square" or "hex"-ish round (square)', ...COMMON_PARAMS],
  example: { size: 20, region: 'F5' },
  run(img, a) {
    const size = Math.max(2, Math.round(num(a, 'size', 16, 2, 2000)))
    const src = clone(img)
    for (let by = 0; by < img.h; by += size) {
      for (let bx = 0; bx < img.w; bx += size) {
        const x1 = Math.min(img.w, bx + size)
        const y1 = Math.min(img.h, by + size)
        const avg = [0, 0, 0, 0]
        let n = 0
        for (let y = by; y < y1; y++) for (let x = bx; x < x1; x++) { const p = (y * img.w + x) * 4; for (let c = 0; c < 4; c++) avg[c] += src.d[p + c]; n++ }
        for (let c = 0; c < 4; c++) avg[c] /= n
        for (let y = by; y < y1; y++) for (let x = bx; x < x1; x++) { const p = (y * img.w + x) * 4; for (let c = 0; c < 4; c++) img.d[p + c] = avg[c] }
      }
    }
  }
}

const dropShadow: Op = {
  name: 'drop_shadow',
  group: 'retouch',
  summary: 'a shadow behind the opaque shape, from its transparency (pad first for room)',
  params: [
    'offset_x, offset_y: where the shadow falls, in pixels (8, 8)',
    'blur: softness in pixels (12)',
    'opacity: 0 to 100 (60)',
    'colour: the shadow colour ("#000000")'
  ],
  example: { offset_x: 10, offset_y: 10, blur: 16 },
  run(img, a, ctx) {
    const ox = Math.round(num(a, 'offset_x', num(a, 'x', 8)))
    const oy = Math.round(num(a, 'offset_y', num(a, 'y', 8)))
    const blurR = num(a, 'blur', 12, 0, 400)
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 0.6)))
    const col = parseColor(a.colour ?? a.color, [0, 0, 0, 1])
    // The alpha of the shape, offset and blurred, is the shadow's coverage.
    const sh = make(img.w, img.h)
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const sx = x - ox
        const sy = y - oy
        if (sx < 0 || sy < 0 || sx >= img.w || sy >= img.h) continue
        sh.d[(y * img.w + x) * 4 + 3] = img.d[(sy * img.w + sx) * 4 + 3]
      }
    }
    const blurred = blurR > 0 ? blurImg(sh, blurR) : sh
    const src = clone(img)
    for (let p = 0; p < img.d.length; p += 4) {
      const sa = Math.min(1, Math.max(0, blurred.d[p + 3])) * op
      if (sa <= 0) continue
      const fa = src.d[p + 3]
      // Shadow sits under the shape: combine, then the shape over it.
      const shadowR = toLin(col[0]) * sa
      const shadowG = toLin(col[1]) * sa
      const shadowB = toLin(col[2]) * sa
      const outA = sa + fa * (1 - sa)
      for (let c = 0; c < 3; c++) {
        const shadow = [shadowR, shadowG, shadowB][c]
        const front = toLin(src.d[p + c]) * fa
        img.d[p + c] = toSrgb((front + shadow * (1 - fa)) / (outA || 1))
      }
      img.d[p + 3] = outA
    }
    ctx.note('drop_shadow: the shadow falls within the current canvas; pad the image first if it is cut off.')
  }
}

register([vignette, filmGrain, glow, tiltShift, pixelate, dropShadow])
alias('grain', 'film_grain')
alias('bloom', 'glow')
alias('miniature', 'tilt_shift')
alias('mosaic', 'pixelate')
alias('shadow', 'drop_shadow')
