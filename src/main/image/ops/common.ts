/**
 * Helpers shared by the operation files: per-pixel loops, whole-image blur, a guided filter, small
 * convolutions. Each keeps to the pixel conventions in pixels.ts (Float32 RGBA, display-referred;
 * light-physical work in linear light).
 */

import { type Img, blurPlane, clone, lumaPlane, make, toLin, toSrgb } from '../pixels'

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

/** Run f over every pixel's encoded values, in place. A fresh buffer per call, so it is reentrant. */
export function each(img: Img, f: (p: Float64Array) => void): void {
  const p = new Float64Array(4)
  const d = img.d
  for (let i = 0; i < d.length; i += 4) {
    p[0] = d[i]
    p[1] = d[i + 1]
    p[2] = d[i + 2]
    p[3] = d[i + 3]
    f(p)
    d[i] = p[0]
    d[i + 1] = p[1]
    d[i + 2] = p[2]
    d[i + 3] = p[3]
  }
}

/** The three colour planes in linear light, premultiplied by opacity, plus the opacity plane. */
export function toLinearPlanes(img: Img): { r: Float32Array; g: Float32Array; b: Float32Array; a: Float32Array } {
  const n = img.w * img.h
  const r = new Float32Array(n)
  const g = new Float32Array(n)
  const b = new Float32Array(n)
  const a = new Float32Array(n)
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const al = img.d[p + 3]
    a[i] = al
    r[i] = toLin(img.d[p]) * al
    g[i] = toLin(img.d[p + 1]) * al
    b[i] = toLin(img.d[p + 2]) * al
  }
  return { r, g, b, a }
}

/** Gaussian blur of a whole image, in linear light, opacity-weighted so edges do not darken. */
export function blurImg(img: Img, sigma: number): Img {
  if (sigma <= 0.3) return clone(img)
  const { r, g, b, a } = toLinearPlanes(img)
  const br = blurPlane(r, img.w, img.h, sigma)
  const bg = blurPlane(g, img.w, img.h, sigma)
  const bb = blurPlane(b, img.w, img.h, sigma)
  const ba = blurPlane(a, img.w, img.h, sigma)
  const out = make(img.w, img.h)
  for (let i = 0, p = 0; i < br.length; i++, p += 4) {
    const al = ba[i]
    const inv = al > 1e-6 ? 1 / al : 0
    out.d[p] = toSrgb(br[i] * inv)
    out.d[p + 1] = toSrgb(bg[i] * inv)
    out.d[p + 2] = toSrgb(bb[i] * inv)
    out.d[p + 3] = Math.min(1, Math.max(0, al))
  }
  return out
}

/** Blur one plane (shared wrapper). */
export const blur1 = (plane: Float32Array, w: number, h: number, sigma: number): Float32Array => blurPlane(plane, w, h, sigma)

/** Mean of a plane over a box, by two blurred integral-free passes (reuses blurPlane as box≈gauss). */
export function guided(guide: Float32Array, p: Float32Array, w: number, h: number, sigma: number, eps: number): Float32Array {
  const n = guide.length
  const mean = (x: Float32Array): Float32Array => blurPlane(x, w, h, sigma)
  const ip = new Float32Array(n)
  const ii = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    ip[i] = guide[i] * p[i]
    ii[i] = guide[i] * guide[i]
  }
  const mI = mean(guide)
  const mP = mean(p)
  const mIP = mean(ip)
  const mII = mean(ii)
  const A = new Float32Array(n)
  const B = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const cov = mIP[i] - mI[i] * mP[i]
    const v = mII[i] - mI[i] * mI[i]
    A[i] = cov / (v + eps)
    B[i] = mP[i] - A[i] * mI[i]
  }
  const mA = mean(A)
  const mB = mean(B)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = mA[i] * guide[i] + mB[i]
  return out
}

/** Edge-preserving smoothing of a whole image (guided filter, luma as guide), in encoded space. */
export function guidedSmooth(img: Img, radius: number, strength: number): Img {
  const guide = lumaPlane(img)
  const eps = strength * strength
  const out = clone(img)
  for (let c = 0; c < 3; c++) {
    const plane = new Float32Array(img.w * img.h)
    for (let i = 0; i < plane.length; i++) plane[i] = img.d[i * 4 + c]
    const sm = guided(guide, plane, img.w, img.h, radius, eps)
    for (let i = 0; i < plane.length; i++) out.d[i * 4 + c] = sm[i]
  }
  return out
}

/** Sobel gradient magnitude of brightness, 0..~1, per pixel. */
export function sobel(img: Img): Float32Array {
  const L = lumaPlane(img)
  const w = img.w
  const h = img.h
  const out = new Float32Array(w * h)
  const at = (x: number, y: number): number => L[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))]
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1)
      const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1)
      out[y * w + x] = Math.hypot(gx, gy) / 4
    }
  }
  return out
}

/** A bilinear sample of an image at a fractional position, premultiplied, returning encoded RGBA. */
export function sampleBilinear(img: Img, x: number, y: number, out: number[]): void {
  if (x < -1 || y < -1 || x > img.w || y > img.h) {
    out[0] = out[1] = out[2] = out[3] = 0
    return
  }
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const tx = x - x0
  const ty = y - y0
  const px = (xx: number, yy: number, c: number): number => {
    const cx = Math.min(img.w - 1, Math.max(0, xx))
    const cy = Math.min(img.h - 1, Math.max(0, yy))
    const p = (cy * img.w + cx) * 4
    const a = img.d[p + 3]
    return c === 3 ? a : toLin(img.d[p + c]) * a
  }
  for (let c = 0; c < 4; c++) {
    const top = px(x0, y0, c) * (1 - tx) + px(x0 + 1, y0, c) * tx
    const bot = px(x0, y0 + 1, c) * (1 - tx) + px(x0 + 1, y0 + 1, c) * tx
    out[c] = top * (1 - ty) + bot * ty
  }
  const a = out[3]
  const inv = a > 1e-6 ? 1 / a : 0
  out[0] = toSrgb(out[0] * inv)
  out[1] = toSrgb(out[1] * inv)
  out[2] = toSrgb(out[2] * inv)
}

/** A feathered coverage plane for a rectangle, 1 inside, falling to 0 over `feather` px at the edge. */
export function rectCoverage(w: number, h: number, rx: number, ry: number, rw: number, rh: number, feather: number): Float32Array {
  const m = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    const dy = y < ry || y >= ry + rh ? -1 : Math.min(y - ry + 0.5, ry + rh - y - 0.5)
    for (let x = 0; x < w; x++) {
      if (dy < 0 || x < rx || x >= rx + rw) continue
      const d = Math.min(dy, x - rx + 0.5, rx + rw - x - 0.5)
      m[y * w + x] = feather > 0 ? Math.min(1, d / feather) : 1
    }
  }
  return m
}
