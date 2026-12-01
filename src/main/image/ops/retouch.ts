/**
 * Retouch: sharpen, blur, denoise, and spot work (heal, clone, dust and scratches, red-eye, fringe).
 * All change the active layer's pixels in place at the same size, so region, mask, feather and mix
 * apply through the engine.
 */

import { type Img, blurPlane, clone, lumaPlane, luma, rgbToHsl } from '../pixels'
import { type Args, OpError, amount, num, point, region, text } from '../args'
import { COMMON_PARAMS, type Op, register, alias } from '../catalogue'
import { blurImg, each, guidedSmooth, sobel } from './common'

const sharpen: Op = {
  name: 'sharpen',
  group: 'retouch',
  summary: 'unsharp mask: make edges crisper',
  params: [
    'amount: 0 to 300 (percent); how strongly edges are boosted (80)',
    'radius: edge width in pixels (1)',
    'threshold: 0 to 255; leave differences smaller than this alone, to spare noise (0)',
    ...COMMON_PARAMS
  ],
  example: { amount: 120, radius: 1.2 },
  run(img, a) {
    const amt = num(a, 'amount', 80, 0, 1000) / 100
    const radius = num(a, 'radius', 1, 0.1, 200)
    const thr = num(a, 'threshold', 0, 0, 255) / 255
    if (amt <= 0) return
    const blurred = blurImg(img, radius)
    for (let p = 0; p < img.d.length; p += 4) {
      for (let c = 0; c < 3; c++) {
        const d = img.d[p + c] - blurred.d[p + c]
        if (Math.abs(d) >= thr) img.d[p + c] += amt * d
      }
    }
  }
}

const blur: Op = {
  name: 'blur',
  group: 'retouch',
  summary: 'soften: gaussian, or a directional motion blur',
  params: [
    'radius: blur amount in pixels (4)',
    'type: "gaussian" or "motion" (gaussian)',
    'angle: for motion, degrees (0)',
    'length: for motion, in pixels (uses radius)',
    ...COMMON_PARAMS
  ],
  example: { radius: 6 },
  run(img, a) {
    const type = text(a, 'type', 'gaussian').toLowerCase()
    if (type.startsWith('motion')) {
      const len = num(a, 'length', num(a, 'radius', 10), 1, 500)
      const ang = (num(a, 'angle', 0) * Math.PI) / 180
      const dx = Math.cos(ang)
      const dy = Math.sin(ang)
      const steps = Math.max(2, Math.round(len))
      const src = clone(img)
      const sample = [0, 0, 0, 0]
      for (let y = 0; y < img.h; y++) {
        for (let x = 0; x < img.w; x++) {
          sample[0] = sample[1] = sample[2] = sample[3] = 0
          for (let k = 0; k < steps; k++) {
            const t = (k / (steps - 1) - 0.5) * len
            const sx = Math.min(img.w - 1, Math.max(0, Math.round(x + dx * t)))
            const sy = Math.min(img.h - 1, Math.max(0, Math.round(y + dy * t)))
            const p = (sy * img.w + sx) * 4
            for (let c = 0; c < 4; c++) sample[c] += src.d[p + c]
          }
          const o = (y * img.w + x) * 4
          for (let c = 0; c < 4; c++) img.d[o + c] = sample[c] / steps
        }
      }
      return
    }
    const r = blurImg(img, num(a, 'radius', 4, 0.3, 500))
    img.d.set(r.d)
  }
}

const denoise: Op = {
  name: 'denoise',
  group: 'retouch',
  summary: 'reduce noise while keeping edges (guided filter), colour noise more than detail',
  params: [
    'strength: 0 to 100 (50)',
    'radius: in pixels (3)',
    'detail: 0 to 100, how much fine detail to keep (50)',
    ...COMMON_PARAMS
  ],
  example: { strength: 60 },
  run(img, a) {
    const strength = Math.min(1, Math.abs(amount(a, 'strength', 0.5)))
    if (strength <= 0) return
    const radius = num(a, 'radius', 3, 1, 60)
    const detail = Math.min(1, Math.max(0, amount(a, 'detail', 0.5)))
    const eps = 0.0005 + strength * 0.01
    const smooth = guidedSmooth(img, radius, Math.sqrt(eps))
    // Keep some of the original's fine detail (the high frequencies) per the detail setting.
    const low = blurPlane(lumaPlane(img), img.w, img.h, radius)
    const L = lumaPlane(img)
    for (let i = 0, p = 0; i < L.length; i++, p += 4) {
      const hi = (L[i] - low[i]) * detail
      for (let c = 0; c < 3; c++) img.d[p + c] = smooth.d[p + c] + hi
    }
  }
}

const dustScratches: Op = {
  name: 'dust_scratches',
  group: 'retouch',
  summary: 'remove specks and scratches with a median, only where they stand out',
  params: ['radius: speck size in pixels (2)', 'threshold: 0 to 255; only replace pixels that differ more than this (20)', ...COMMON_PARAMS],
  example: { radius: 2, threshold: 16 },
  run(img, a) {
    const r = Math.round(num(a, 'radius', 2, 1, 10))
    const thr = num(a, 'threshold', 20, 0, 255) / 255
    const src = clone(img)
    const vals: number[] = []
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const o = (y * img.w + x) * 4
        for (let c = 0; c < 3; c++) {
          vals.length = 0
          for (let dy = -r; dy <= r; dy++) {
            const yy = Math.min(img.h - 1, Math.max(0, y + dy))
            for (let dx = -r; dx <= r; dx++) {
              const xx = Math.min(img.w - 1, Math.max(0, x + dx))
              vals.push(src.d[(yy * img.w + xx) * 4 + c])
            }
          }
          vals.sort((p, q) => p - q)
          const med = vals[vals.length >> 1]
          if (Math.abs(src.d[o + c] - med) > thr) img.d[o + c] = med
        }
      }
    }
  }
}

const heal: Op = {
  name: 'heal',
  group: 'retouch',
  summary: 'remove a blemish by filling an area smoothly from its surroundings',
  params: ['region: the area to heal (required): [x, y, w, h], a grid cell, or use a mask', 'mask: a named mask to heal instead of a region', ...COMMON_PARAMS],
  example: { region: 'D4' },
  run(img, a, ctx) {
    const mask = a.mask != null ? ctx.mask(text(a, 'mask')) : null
    const r = !mask ? region(a.region, img, null) : null
    if (!mask && (!r || !r.w || !r.h)) throw new OpError('heal needs region (the blemish) or mask')
    const inside = (x: number, y: number): boolean => (mask ? mask[y * img.w + x] > 0.5 : x >= r!.x && x < r!.x + r!.w && y >= r!.y && y < r!.y + r!.h)
    // Diffuse colour inward from the boundary: repeatedly average, holding known pixels fixed.
    const work = clone(img)
    const x0 = mask ? 0 : Math.max(0, r!.x - 2)
    const y0 = mask ? 0 : Math.max(0, r!.y - 2)
    const x1 = mask ? img.w : Math.min(img.w, r!.x + r!.w + 2)
    const y1 = mask ? img.h : Math.min(img.h, r!.y + r!.h + 2)
    const span = Math.max(mask ? img.w : r!.w, mask ? img.h : r!.h)
    const iters = Math.min(400, Math.max(20, span * 2))
    for (let it = 0; it < iters; it++) {
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          if (!inside(x, y)) continue
          const o = (y * img.w + x) * 4
          for (let c = 0; c < 4; c++) {
            const l = work.d[(y * img.w + Math.max(0, x - 1)) * 4 + c]
            const rt = work.d[(y * img.w + Math.min(img.w - 1, x + 1)) * 4 + c]
            const u = work.d[(Math.max(0, y - 1) * img.w + x) * 4 + c]
            const dn = work.d[(Math.min(img.h - 1, y + 1) * img.w + x) * 4 + c]
            work.d[o + c] = (l + rt + u + dn) / 4
          }
        }
      }
    }
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (inside(x, y)) { const o = (y * img.w + x) * 4; img.d[o] = work.d[o]; img.d[o + 1] = work.d[o + 1]; img.d[o + 2] = work.d[o + 2]; img.d[o + 3] = work.d[o + 3] }
    ctx.note('heal: filled the area from its surroundings. For a textured area, clone from a similar spot instead.')
  }
}

const cloneOp: Op = {
  name: 'clone',
  group: 'retouch',
  summary: 'copy pixels from one place to another (clone stamp)',
  params: [
    'from: the source point to copy from: [x, y] or a grid cell (required)',
    'to: where to paste it, the centre of the stamp (required)',
    'radius: the stamp radius in pixels (30)',
    'feather: soft edge in pixels (radius/3)',
    'opacity: 0 to 100 (100)'
  ],
  example: { from: [120, 80], to: [300, 210], radius: 40 },
  run(img, a, ctx) {
    const from = point(a.from, img)
    const to = point(a.to, img)
    if (!from || !to) throw new OpError('clone needs from and to points')
    const radius = num(a, 'radius', 30, 1, 2000)
    const feather = num(a, 'feather', radius / 3, 0)
    const op = Math.min(1, Math.abs(amount(a, 'opacity', 1)))
    const src = clone(img)
    const dx = from[0] - to[0]
    const dy = from[1] - to[1]
    const r2 = radius * radius
    for (let yy = -Math.ceil(radius); yy <= radius; yy++) {
      for (let xx = -Math.ceil(radius); xx <= radius; xx++) {
        const d2 = xx * xx + yy * yy
        if (d2 > r2) continue
        const tx = to[0] + xx
        const ty = to[1] + yy
        const sx = tx + dx
        const sy = ty + dy
        if (tx < 0 || ty < 0 || tx >= img.w || ty >= img.h || sx < 0 || sy < 0 || sx >= img.w || sy >= img.h) continue
        const dist = Math.sqrt(d2)
        const k = (feather > 0 ? Math.min(1, (radius - dist) / feather) : 1) * op
        const dp = (ty * img.w + tx) * 4
        const sp = (Math.round(sy) * img.w + Math.round(sx)) * 4
        for (let c = 0; c < 4; c++) img.d[dp + c] = img.d[dp + c] + (src.d[sp + c] - img.d[dp + c]) * k
      }
    }
    ctx.note(`clone: copied a ${Math.round(radius)}px stamp from (${from[0]}, ${from[1]}) to (${to[0]}, ${to[1]}).`)
  }
}

const redEye: Op = {
  name: 'red_eye',
  group: 'retouch',
  summary: 'remove red-eye in a selected area',
  params: ['region: the eye area (required), or a point near it', 'strength: 0 to 100 (100)'],
  example: { region: 'E4' },
  run(img, a, ctx) {
    let r = region(a.region, img, null)
    if (!r || !r.w) {
      const p = point(a.region ?? a.at, img)
      if (p) r = { x: Math.max(0, p[0] - 20), y: Math.max(0, p[1] - 20), w: 40, h: 40 }
    }
    if (!r || !r.w) throw new OpError('red_eye needs region (the eye) or a point')
    const strength = Math.min(1, Math.abs(amount(a, 'strength', 1)))
    let fixed = 0
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        const p = (y * img.w + x) * 4
        const red = img.d[p]
        const g = img.d[p + 1]
        const b = img.d[p + 2]
        // Red pupils: red clearly dominant over green and blue.
        if (red > 0.35 && red > g * 1.6 && red > b * 1.6) {
          const grey = g * 0.6 + b * 0.4
          img.d[p] = red + (grey - red) * strength
          fixed++
        }
      }
    }
    ctx.note(`red_eye: toned down ${fixed} red pixels.`)
  }
}

const fringe: Op = {
  name: 'fringe_removal',
  group: 'retouch',
  summary: 'remove colour fringing (purple/green) along high-contrast edges',
  params: ['strength: 0 to 100 (70)', 'colour: "purple", "green" or "all" (all)', ...COMMON_PARAMS],
  example: { strength: 70 },
  run(img, a) {
    const strength = Math.min(1, Math.abs(amount(a, 'strength', 0.7)))
    const which = text(a, 'colour', text(a, 'color', 'all')).toLowerCase()
    const edges = sobel(img)
    const hsl = [0, 0, 0]
    for (let i = 0, p = 0; i < edges.length; i++, p += 4) {
      if (edges[i] < 0.08) continue
      rgbToHsl(img.d[p], img.d[p + 1], img.d[p + 2], hsl)
      const hue = hsl[0] * 360
      const isPurple = hue > 260 && hue < 320
      const isGreen = hue > 80 && hue < 160
      if ((which === 'all' || which === 'purple') && isPurple) desat(img, p, strength * Math.min(1, edges[i] * 4))
      else if ((which === 'all' || which === 'green') && isGreen) desat(img, p, strength * Math.min(1, edges[i] * 4))
    }
  }
}

function desat(img: Img, p: number, k: number): void {
  const L = luma(img.d[p], img.d[p + 1], img.d[p + 2])
  for (let c = 0; c < 3; c++) img.d[p + c] += (L - img.d[p + c]) * k
}

register([sharpen, blur, denoise, dustScratches, heal, cloneOp, redEye, fringe])
alias('unsharp', 'sharpen')
alias('unsharp_mask', 'sharpen')
alias('gaussian_blur', 'blur')
alias('motion_blur', 'blur')
alias('noise_reduction', 'denoise')
alias('despeckle', 'dust_scratches')
alias('clone_stamp', 'clone')
alias('defringe', 'fringe_removal')
alias('remove_red_eye', 'red_eye')

export const _retouchTest = { desat }
