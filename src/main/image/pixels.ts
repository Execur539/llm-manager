/**
 * Pixels, and the arithmetic every image operation shares.
 *
 * An image is Float32 RGBA, display-referred: sRGB-encoded values where 0 is black and 1 is white,
 * with values outside that range allowed, so a chain of adjustments never clips or bands part way.
 * Operations that are physically about light (exposure, white balance, resizing, blur, blending)
 * convert to linear light inside and back; the ones photographers think of on the encoded curve
 * (levels, curves, contrast) work on the values as they are.
 *
 * Plain TypeScript with no imports, so it runs in a worker thread and in a plain-Node check alike.
 */

export interface Img {
  w: number
  h: number
  /** RGBA, row by row, four floats a pixel. */
  d: Float32Array
}

export function make(w: number, h: number): Img {
  return { w, h, d: new Float32Array(w * h * 4) }
}

export function clone(img: Img): Img {
  return { w: img.w, h: img.h, d: new Float32Array(img.d) }
}

// ------------------------------------------------------------------ sRGB and linear light

const LUT_N = 4096
const TO_LIN = new Float32Array(LUT_N + 2)
const TO_SRGB = new Float32Array(LUT_N + 2)
const exactToLin = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
const exactToSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)
for (let i = 0; i <= LUT_N + 1; i++) {
  TO_LIN[i] = exactToLin(i / LUT_N)
  // Indexed by the square root of the linear value: the curve is steep near black, and a table
  // spaced evenly in linear light would be coarse exactly where the eye is most sensitive.
  TO_SRGB[i] = exactToSrgb((i / LUT_N) * (i / LUT_N))
}

/** sRGB-encoded to linear light. Exact outside 0 to 1, from a table with interpolation inside. */
export function toLin(v: number): number {
  if (v <= 0) return v / 12.92
  if (v >= 1) return exactToLin(v)
  const f = v * LUT_N
  const i = f | 0
  return TO_LIN[i] + (TO_LIN[i + 1] - TO_LIN[i]) * (f - i)
}

/** Linear light to sRGB-encoded. */
export function toSrgb(v: number): number {
  if (v <= 0) return v * 12.92
  if (v >= 1) return exactToSrgb(v)
  const f = Math.sqrt(v) * LUT_N
  const i = f | 0
  return TO_SRGB[i] + (TO_SRGB[i + 1] - TO_SRGB[i]) * (f - i)
}

/** Brightness as the eye weighs the channels (Rec. 709), of encoded values. */
export const luma = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b

// ------------------------------------------------------------------ colour spaces

/** Hue in turns (0 to 1), saturation and lightness, from encoded RGB. */
export function rgbToHsl(r: number, g: number, b: number, out: Float32Array | number[]): void {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  let h = 0
  let s = 0
  if (d > 1e-7) {
    s = d / (1 - Math.abs(2 * l - 1) || 1e-7)
    if (max === r) h = ((g - b) / d + 6) % 6
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h /= 6
  }
  out[0] = h
  out[1] = Math.min(1, Math.max(0, s))
  out[2] = l
}

export function hslToRgb(h: number, s: number, l: number, out: Float32Array | number[]): void {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = (((h % 1) + 1) % 1) * 6
  const x = c * (1 - Math.abs((hp % 2) - 1))
  let r = 0
  let g = 0
  let b = 0
  if (hp < 1) [r, g] = [c, x]
  else if (hp < 2) [r, g] = [x, c]
  else if (hp < 3) [g, b] = [c, x]
  else if (hp < 4) [g, b] = [x, c]
  else if (hp < 5) [r, b] = [x, c]
  else [r, b] = [c, x]
  const m = l - c / 2
  out[0] = r + m
  out[1] = g + m
  out[2] = b + m
}

const labF = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)

/** CIE L*a*b* (D65) from encoded sRGB: the space colour differences are measured in. */
export function rgbToLab(r: number, g: number, b: number, out: Float32Array | number[]): void {
  const R = toLin(r)
  const G = toLin(g)
  const B = toLin(b)
  const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047
  const Y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B
  const Z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883
  const fx = labF(X)
  const fy = labF(Y)
  const fz = labF(Z)
  out[0] = 116 * fy - 16
  out[1] = 500 * (fx - fy)
  out[2] = 200 * (fy - fz)
}

const labFInv = (t: number): number => (t > 0.206893 ? t * t * t : (t - 16 / 116) / 7.787)

/** Encoded sRGB from CIE L*a*b* (D65). */
export function labToRgb(L: number, a: number, b: number, out: Float32Array | number[]): void {
  const fy = (L + 16) / 116
  const X = labFInv(fy + a / 500) * 0.95047
  const Y = labFInv(fy)
  const Z = labFInv(fy - b / 200) * 1.08883
  out[0] = toSrgb(3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z)
  out[1] = toSrgb(-0.969266 * X + 1.8760108 * Y + 0.041556 * Z)
  out[2] = toSrgb(0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z)
}

/** Smooth step from 0 at e0 to 1 at e1. */
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** A colour as the model gives it: "#rrggbb", "#rgb", [r, g, b] in 0 to 255, or a few names. */
export function parseColor(v: unknown, fallback: [number, number, number, number] = [0, 0, 0, 1]): [number, number, number, number] {
  const named: Record<string, string> = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#00ff00', blue: '#0000ff', yellow: '#ffff00',
    cyan: '#00ffff', magenta: '#ff00ff', gray: '#808080', grey: '#808080', orange: '#ff8000', transparent: '#00000000'
  }
  if (Array.isArray(v) && v.length >= 3) {
    return [Number(v[0]) / 255, Number(v[1]) / 255, Number(v[2]) / 255, v.length > 3 ? Number(v[3]) : 1]
  }
  if (typeof v !== 'string') return fallback
  let s = (named[v.toLowerCase()] ?? v).replace(/^#/, '')
  if (s.length === 3 || s.length === 4) s = [...s].map((c) => c + c).join('')
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return fallback
  const n = (i: number): number => parseInt(s.slice(i, i + 2), 16) / 255
  return [n(0), n(2), n(4), s.length === 8 ? n(6) : 1]
}

export const toHex = (r: number, g: number, b: number): string =>
  '#' + [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')

// ------------------------------------------------------------------ positions

/** A length along an axis: a number up to 1 is a fraction of it, above 1 is pixels, "25%" is a percentage. */
export function along(v: unknown, size: number, fallback: number): number {
  if (typeof v === 'string' && v.trim().endsWith('%')) return (parseFloat(v) / 100) * size
  const n = Number(v)
  if (v == null || v === '' || !Number.isFinite(n)) return fallback
  return Math.abs(n) <= 1 ? n * size : n
}

// ------------------------------------------------------------------ resampling and blur

/** Area average down to a smaller size: for previews and for measurements, on values as they are. */
export function shrink(img: Img, w: number, h: number): Img {
  const out = make(w, h)
  const sx = img.w / w
  const sy = img.h / h
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy)
    const y1 = Math.max(y0 + 1, Math.min(img.h, Math.floor((y + 1) * sy)))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx)
      const x1 = Math.max(x0 + 1, Math.min(img.w, Math.floor((x + 1) * sx)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * img.w + x0) * 4
        for (let xx = x0; xx < x1; xx++, p += 4) {
          r += img.d[p]
          g += img.d[p + 1]
          b += img.d[p + 2]
          a += img.d[p + 3]
        }
      }
      const n = (y1 - y0) * (x1 - x0)
      const o = (y * w + x) * 4
      out.d[o] = r / n
      out.d[o + 1] = g / n
      out.d[o + 2] = b / n
      out.d[o + 3] = a / n
    }
  }
  return out
}

const lanczos = (x: number, a: number): number => {
  if (x === 0) return 1
  if (x <= -a || x >= a) return 0
  const px = Math.PI * x
  return (a * Math.sin(px) * Math.sin(px / a)) / (px * px)
}

/** One axis of a separable resize: for each output position, the input taps and their weights. */
function taps(inN: number, outN: number, a: number): { start: Int32Array; weights: Float32Array; n: number } {
  const scale = inN / outN
  const support = a * Math.max(1, scale)
  const n = Math.ceil(support * 2) + 1
  const start = new Int32Array(outN)
  const weights = new Float32Array(outN * n)
  for (let o = 0; o < outN; o++) {
    const centre = (o + 0.5) * scale - 0.5
    const s = Math.floor(centre - support) + 1
    start[o] = s
    let sum = 0
    for (let k = 0; k < n; k++) {
      const w = lanczos((s + k - centre) / Math.max(1, scale), a)
      weights[o * n + k] = w
      sum += w
    }
    for (let k = 0; k < n; k++) weights[o * n + k] /= sum || 1
  }
  return { start, weights, n }
}

/**
 * High-quality resize (Lanczos 3), in linear light and with colour weighted by opacity, so that
 * edges neither darken nor pick up the colour of transparent pixels.
 */
export function resize(img: Img, w: number, h: number): Img {
  if (w === img.w && h === img.h) return clone(img)
  // To linear, premultiplied.
  const src = new Float32Array(img.d.length)
  for (let p = 0; p < src.length; p += 4) {
    const a = img.d[p + 3]
    src[p] = toLin(img.d[p]) * a
    src[p + 1] = toLin(img.d[p + 1]) * a
    src[p + 2] = toLin(img.d[p + 2]) * a
    src[p + 3] = a
  }
  const tx = taps(img.w, w, 3)
  const mid = new Float32Array(w * img.h * 4)
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let k = 0; k < tx.n; k++) {
        const sx = Math.min(img.w - 1, Math.max(0, tx.start[x] + k))
        const wt = tx.weights[x * tx.n + k]
        const p = (y * img.w + sx) * 4
        r += src[p] * wt
        g += src[p + 1] * wt
        b += src[p + 2] * wt
        a += src[p + 3] * wt
      }
      const o = (y * w + x) * 4
      mid[o] = r
      mid[o + 1] = g
      mid[o + 2] = b
      mid[o + 3] = a
    }
  }
  const ty = taps(img.h, h, 3)
  const out = make(w, h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let k = 0; k < ty.n; k++) {
        const sy = Math.min(img.h - 1, Math.max(0, ty.start[y] + k))
        const wt = ty.weights[y * ty.n + k]
        const p = (sy * w + x) * 4
        r += mid[p] * wt
        g += mid[p + 1] * wt
        b += mid[p + 2] * wt
        a += mid[p + 3] * wt
      }
      const o = (y * w + x) * 4
      const alpha = Math.min(1, Math.max(0, a))
      const inv = alpha > 1e-6 ? 1 / alpha : 0
      out.d[o] = toSrgb(r * inv)
      out.d[o + 1] = toSrgb(g * inv)
      out.d[o + 2] = toSrgb(b * inv)
      out.d[o + 3] = alpha
    }
  }
  return out
}

/**
 * Gaussian blur of one plane, as three passes of a box blur, which is within a few percent of the
 * real thing and costs the same whatever the radius.
 */
export function blurPlane(plane: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma <= 0.3) return new Float32Array(plane)
  // Box widths whose three passes have the wanted variance.
  const ideal = Math.sqrt((12 * sigma * sigma) / 3 + 1)
  let lo = Math.floor(ideal)
  if (lo % 2 === 0) lo--
  const hi = lo + 2
  const m = Math.round((12 * sigma * sigma - 3 * lo * lo - 12 * lo - 9) / (-4 * lo - 4))
  const a = new Float32Array(plane)
  const b = new Float32Array(plane.length)
  // Each pass goes across into b and back down into a, so a holds the result.
  for (let pass = 0; pass < 3; pass++) {
    const r = ((pass < m ? lo : hi) - 1) / 2
    boxH(a, b, w, h, r)
    boxV(b, a, w, h, r)
  }
  return a
}

function boxH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const n = 2 * r + 1
  for (let y = 0; y < h; y++) {
    const row = y * w
    let sum = 0
    for (let k = -r; k <= r; k++) sum += src[row + Math.min(w - 1, Math.max(0, k))]
    for (let x = 0; x < w; x++) {
      dst[row + x] = sum / n
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]
    }
  }
}

function boxV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const n = 2 * r + 1
  for (let x = 0; x < w; x++) {
    let sum = 0
    for (let k = -r; k <= r; k++) sum += src[Math.min(h - 1, Math.max(0, k)) * w + x]
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / n
      sum += src[Math.min(h - 1, y + r + 1) * w + x] - src[Math.max(0, y - r) * w + x]
    }
  }
}

/** The encoded brightness of every pixel, as one plane. */
export function lumaPlane(img: Img): Float32Array {
  const out = new Float32Array(img.w * img.h)
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = luma(img.d[p], img.d[p + 1], img.d[p + 2])
  return out
}

/** A smooth curve through points, never overshooting between them (monotone cubic), as a function of x. */
export function curveThrough(points: [number, number][]): (x: number) => number {
  const pts = [...points].sort((a, b) => a[0] - b[0]).filter((p, i, all) => i === 0 || p[0] > all[i - 1][0])
  if (pts.length === 0) return (x) => x
  if (pts.length === 1) return () => pts[0][1]
  const n = pts.length
  const dx: number[] = []
  const slope: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1][0] - pts[i][0])
    slope.push((pts[i + 1][1] - pts[i][1]) / dx[i])
  }
  const m = new Array<number>(n)
  m[0] = slope[0]
  m[n - 1] = slope[n - 2]
  for (let i = 1; i < n - 1; i++) m[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      m[i] = 0
      m[i + 1] = 0
      continue
    }
    const a = m[i] / slope[i]
    const b = m[i + 1] / slope[i]
    const s = a * a + b * b
    if (s > 9) {
      const t = 3 / Math.sqrt(s)
      m[i] = t * a * slope[i]
      m[i + 1] = t * b * slope[i]
    }
  }
  return (x) => {
    if (x <= pts[0][0]) return pts[0][1] + (x - pts[0][0]) * m[0]
    if (x >= pts[n - 1][0]) return pts[n - 1][1] + (x - pts[n - 1][0]) * m[n - 1]
    let i = 0
    while (x > pts[i + 1][0]) i++
    const t = (x - pts[i][0]) / dx[i]
    const t2 = t * t
    const t3 = t2 * t
    return (2 * t3 - 3 * t2 + 1) * pts[i][1] + (t3 - 2 * t2 + t) * dx[i] * m[i] + (-2 * t3 + 3 * t2) * pts[i + 1][1] + (t3 - t2) * dx[i] * m[i + 1]
  }
}

/** A function of one value as a table over 0 to 1, read with interpolation and extended in a straight line beyond. */
export function tableOf(f: (x: number) => number, n = 1024): (x: number) => number {
  const t = new Float32Array(n + 1)
  for (let i = 0; i <= n; i++) t[i] = f(i / n)
  const lo = (t[1] - t[0]) * n
  const hi = (t[n] - t[n - 1]) * n
  return (x) => {
    if (x <= 0) return t[0] + x * lo
    if (x >= 1) return t[n] + (x - 1) * hi
    const fpos = x * n
    const i = fpos | 0
    return t[i] + (t[i + 1] - t[i]) * (fpos - i)
  }
}
