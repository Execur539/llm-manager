/**
 * Blend modes and compositing, shared by layers, text, shapes, shadows and watermarks.
 *
 * Normal compositing (one layer over another) is done in linear light, so soft edges and partial
 * opacity mix the way light does. The other modes follow the W3C compositing definitions on encoded
 * values, which is where designers expect multiply, screen and overlay to behave as they know them.
 */

import { type Img, make, toLin, toSrgb } from './pixels'

export const BLEND_MODES = [
  'normal', 'multiply', 'screen', 'overlay', 'soft_light', 'hard_light', 'darken', 'lighten',
  'colour_dodge', 'colour_burn', 'linear_dodge', 'linear_burn', 'linear_light', 'vivid_light', 'pin_light',
  'difference', 'exclusion', 'subtract', 'divide', 'hue', 'saturation', 'colour', 'luminosity'
] as const
export type BlendMode = (typeof BLEND_MODES)[number]

const ALIASES: Record<string, BlendMode> = {
  add: 'linear_dodge', plus: 'linear_dodge', dodge: 'colour_dodge', burn: 'colour_burn', color_dodge: 'colour_dodge',
  color_burn: 'colour_burn', color: 'colour', luminance: 'luminosity', softlight: 'soft_light', hardlight: 'hard_light',
  over: 'normal', normal: 'normal'
}

export function readBlend(v: unknown): BlendMode {
  const s = String(v ?? 'normal').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if ((BLEND_MODES as readonly string[]).includes(s)) return s as BlendMode
  return ALIASES[s] ?? 'normal'
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

function sep(mode: BlendMode, b: number, s: number): number {
  switch (mode) {
    case 'multiply':
      return b * s
    case 'screen':
      return b + s - b * s
    case 'overlay':
      return b <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)
    case 'hard_light':
      return s <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)
    case 'soft_light': {
      if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b)
      const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(Math.max(0, b))
      return b + (2 * s - 1) * (d - b)
    }
    case 'darken':
      return Math.min(b, s)
    case 'lighten':
      return Math.max(b, s)
    case 'colour_dodge':
      return b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s))
    case 'colour_burn':
      return b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s)
    case 'linear_dodge':
      return b + s
    case 'linear_burn':
      return b + s - 1
    case 'linear_light':
      return b + 2 * s - 1
    case 'vivid_light':
      return s <= 0.5 ? (s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / (2 * s))) : s >= 1 ? 1 : Math.min(1, b / (2 * (1 - s)))
    case 'pin_light':
      return s <= 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)
    case 'difference':
      return Math.abs(b - s)
    case 'exclusion':
      return b + s - 2 * b * s
    case 'subtract':
      return b - s
    case 'divide':
      return s <= 0 ? 1 : b / s
    default:
      return s
  }
}

// Non-separable modes (W3C): hue, saturation, colour, luminosity.
const lum = (c: number[]): number => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]
function clipColour(c: number[]): number[] {
  const l = lum(c)
  const n = Math.min(c[0], c[1], c[2])
  const x = Math.max(c[0], c[1], c[2])
  let out = c
  if (n < 0) out = out.map((v) => l + ((v - l) * l) / (l - n || 1e-9))
  if (x > 1) out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l || 1e-9))
  return out
}
const setLum = (c: number[], l: number): number[] => {
  const d = l - lum(c)
  return clipColour([c[0] + d, c[1] + d, c[2] + d])
}
const satOf = (c: number[]): number => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2])
function setSat(c: number[], s: number): number[] {
  const idx = [0, 1, 2].sort((a, b) => c[a] - c[b])
  const out = [0, 0, 0]
  const [mn, md, mx] = idx
  if (c[mx] > c[mn]) {
    out[md] = ((c[md] - c[mn]) * s) / (c[mx] - c[mn])
    out[mx] = s
  }
  out[mn] = 0
  return out
}

function nonSep(mode: BlendMode, b: number[], s: number[]): number[] {
  switch (mode) {
    case 'hue':
      return setLum(setSat(s, satOf(b)), lum(b))
    case 'saturation':
      return setLum(setSat(b, satOf(s)), lum(b))
    case 'colour':
      return setLum(s, lum(b))
    default:
      return setLum(b, lum(s))
  }
}

const NON_SEP = new Set<BlendMode>(['hue', 'saturation', 'colour', 'luminosity'])

/**
 * Composite `src` onto `dst` at (x, y), in place.
 * `coverage` (optional, canvas-sized, 0..1) scales the source's opacity per pixel: a layer mask.
 */
export function composite(
  dst: Img,
  src: Img,
  x0: number,
  y0: number,
  opacity = 1,
  mode: BlendMode = 'normal',
  coverage?: Float32Array | null
): void {
  const xs = Math.max(0, x0)
  const ys = Math.max(0, y0)
  const xe = Math.min(dst.w, x0 + src.w)
  const ye = Math.min(dst.h, y0 + src.h)
  const B = [0, 0, 0]
  const S = [0, 0, 0]
  const nsep = NON_SEP.has(mode)
  for (let y = ys; y < ye; y++) {
    for (let x = xs; x < xe; x++) {
      const sp = ((y - y0) * src.w + (x - x0)) * 4
      const dp = (y * dst.w + x) * 4
      let as = clamp01(src.d[sp + 3]) * opacity
      if (coverage) as *= coverage[y * dst.w + x]
      if (as <= 0) continue
      const ab = clamp01(dst.d[dp + 3])
      const ao = as + ab * (1 - as)
      if (mode === 'normal') {
        for (let c = 0; c < 3; c++) {
          const cs = toLin(src.d[sp + c])
          const cb = toLin(dst.d[dp + c])
          dst.d[dp + c] = toSrgb((cs * as + cb * ab * (1 - as)) / (ao || 1))
        }
      } else {
        for (let c = 0; c < 3; c++) {
          B[c] = dst.d[dp + c]
          S[c] = src.d[sp + c]
        }
        const mixed = nsep ? nonSep(mode, B.map(clamp01), S.map(clamp01)) : null
        for (let c = 0; c < 3; c++) {
          const blended = mixed ? mixed[c] : sep(mode, B[c], S[c])
          // Where there is no backdrop the source shows as it is (W3C: Cs' = (1 - ab) Cs + ab B(Cb, Cs)).
          const cs = (1 - ab) * S[c] + ab * blended
          dst.d[dp + c] = (cs * as + B[c] * ab * (1 - as)) / (ao || 1)
        }
      }
      dst.d[dp + 3] = ao
    }
  }
}

/** A transparent image. */
export function transparent(w: number, h: number): Img {
  return make(w, h)
}

/** An image filled with one colour. */
export function filled(w: number, h: number, rgba: [number, number, number, number]): Img {
  const img = make(w, h)
  for (let p = 0; p < img.d.length; p += 4) img.d.set(rgba, p)
  return img
}

/** Paint a colour onto `dst` through a coverage plane the same size as `dst` (text, shapes, strokes). */
export function paint(dst: Img, cov: Float32Array, rgba: [number, number, number, number], mode: BlendMode = 'normal', opacity = 1): void {
  const src = make(dst.w, dst.h)
  for (let i = 0, p = 0; i < cov.length; i++, p += 4) {
    if (!cov[i]) continue
    src.d[p] = rgba[0]
    src.d[p + 1] = rgba[1]
    src.d[p + 2] = rgba[2]
    src.d[p + 3] = rgba[3] * Math.min(1, cov[i])
  }
  composite(dst, src, 0, 0, opacity, mode)
}
